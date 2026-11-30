import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyScenarioEvidence } from './evidence.mjs';

export const repository = 'mlhjyx/gain-saas';
const backendRepo = 'mlhjyx/global-backend';
export const workflow = '.github/workflows/dual-main-patrol.yml';
export const artifactName = (id, attempt) => `dual-main-patrol-${id}-${attempt}`;
const maxAge = 26 * 60 * 60 * 1000;
const schemaVersion = 'dual-main-patrol/v1';
const sha = /^[0-9a-f]{40}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const evidencePath = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/;
const events = ['schedule', 'workflow_dispatch'];
const scenarios = JSON.parse(readFileSync(new URL('./scenarios.json', import.meta.url)));
const assertionIds = Array.from({ length: 14 }, (_, i) => `A${String(i + 1).padStart(2, '0')}`);
const services = ['saas-api', 'saas-worker', 'engine-api', 'engine-customer', 'engine-platform'];
const ready = { prefix: 'ready_in_' };
const baseline = {
  readiness: { checks: [['engine-aggregate', ready], ['saas-db-engine', ready], ['web-static', ready]], evidence: ['engine-health.json'] },
  temporal_poll: { checks: [['customer-poll', ready], ['platform-poll', ready]], evidence: ['checks.jsonl'] },
  relay_inbox_ack: { checks: [['relay-event', 'acked_once_and_applied']], evidence: ['event-delivery.json'] },
  grant: { checks: [['site-grant', 'verified_and_wrong_binding_rejected']], evidence: ['checks.jsonl'] },
  isolation: { checks: [['network-control', 'isolated'], ...services.map(name => [name + '-egress', 'isolated_with_local_control'])],
    evidence: ['network-control.json', ...services.map(name => `network-${name}.json`)] },
};

function requireFact(ok, message) {
  if (!ok) throw new Error(message);
}

const validRef = (ref) => sha.test(ref?.sha ?? '') && sha.test(ref?.tree ?? '');
const validPair = (pair) => validRef(pair?.saas) && validRef(pair?.backend);
const samePair = (left, right) => validPair(left) && validPair(right) &&
  ['saas', 'backend'].every(key => left[key].sha === right[key].sha && left[key].tree === right[key].tree);
const validEngine = (engine, revision) => engine?.revision === revision && digest.test(engine?.digest ?? '') &&
  ((engine.source === 'published' && engine.digestKind === 'registry_manifest') ||
   (engine.source === 'built' && engine.digestKind === 'image_config'));

function evaluate(id, definition, checks, files) {
  const evidence = definition.evidence.filter(path => files.includes(path));
  const observations = definition.checks.map(([name, expected]) => {
    const values = checks.filter(entry => entry.check === name).map(entry => entry.result);
    if (typeof expected === 'string') return { seen: values.length > 0, passed: values.at(-1) === expected };
    return { seen: values.length > 0, passed: typeof values.at(-1) === 'string' && values.at(-1).startsWith(expected.prefix) };
  });
  const passed = observations.every(item => item.passed) && evidence.length === definition.evidence.length;
  return { id, status: passed ? 'passed' : observations.some(item => item.seen) ? 'failed' : 'not_run', evidence };
}

function checksJsonlMatchesStack(checksJsonlText, stackChecks) {
  if (typeof checksJsonlText !== 'string' || !Array.isArray(stackChecks)) return false;
  const normalized = checksJsonlText.replace(/\r\n/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (trimmed.length === 0) return stackChecks.length === 0;
  const lines = trimmed.split('\n');
  if (lines.length !== stackChecks.length) return false;
  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return false;
    }
    const expected = stackChecks[i];
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        !expected || typeof expected !== 'object' || Array.isArray(expected)) {
      return false;
    }
    const parsedKeys = Object.keys(parsed).sort();
    const expectedKeys = Object.keys(expected).sort();
    if (parsedKeys.length !== expectedKeys.length ||
        !parsedKeys.every((key, idx) => key === expectedKeys[idx] && parsed[key] === expected[key])) {
      return false;
    }
  }
  return true;
}

function validInputs(inputs, refs) {
  return validPair(refs) &&
    Boolean(inputs) && typeof inputs === 'object' &&
    inputs.saas === refs.saas.sha && inputs.saasTree === refs.saas.tree &&
    inputs.backend === refs.backend.sha && inputs.backendTree === refs.backend.tree &&
    Number.isSafeInteger(inputs.expectedMigrations?.saas) && inputs.expectedMigrations.saas > 0 &&
    Number.isSafeInteger(inputs.expectedMigrations?.backend) && inputs.expectedMigrations.backend > 0;
}

function assertion(id, checks, files, evidenceFiles, binding, checksConsistent, inputsMatchExpected) {
  const item = scenarios[id];
  if (item?.state === 'runnable') {
    requireFact(['6b', '6c'].includes(item.source) &&
      typeof item.driver === 'string' && /^[a-z0-9-]+[.]sh$/.test(item.driver) &&
      Array.isArray(item.cases) && item.cases.length > 0 &&
      item.cases.every(code => /^A(0[1-9]|1[0-4])-[0-9]{2}$/.test(code)) &&
      Array.isArray(item.checks) && item.checks.length > 0 &&
      item.checks.every(check => check.length === 2 && check.every(value => typeof value === 'string' && value.length > 0)) &&
      Array.isArray(item.evidence) && item.evidence.length > 0 &&
      item.evidence.every(path => evidencePath.test(path)), `invalid scenario ${id}`);
    const evaluated = evaluate(id, item, checks, files);
    const contentOk = evidenceFiles === undefined || verifyScenarioEvidence(item, evidenceFiles, { binding, requireFullPass: false });
    const migrationsOk = item.source !== '6c' || inputsMatchExpected;
    const phaseName = item.phase ?? 'scenarios';
    const scenariosAttempted = checks.some(entry =>
      entry.check === phaseName || entry.check === 'scenarios' || entry.check === `scenario-${item.driver}`);
    const passed = evaluated.status === 'passed' && contentOk && checksConsistent && migrationsOk;
    const status = passed
      ? 'passed'
      : (scenariosAttempted || evaluated.status === 'failed' || evaluated.evidence.length > 0 || !checksConsistent || !migrationsOk ? 'failed' : 'not_run');
    return { id, status, source: item.source, cases: item.cases, evidence: evaluated.evidence };
  }
  requireFact(['blocked', 'not_implemented'].includes(item?.state) && item.reason, `invalid scenario ${id}`);
  return { id, status: item.state === 'blocked' ? 'blocked' : 'not_run', evidence: [], reason: item.reason };
}

const requiredPhases = ['prepare', 'build', 'migrate', 'run', 'scenarios', 'business-scenarios'];

function phasePassed(checks, phase) {
  return checks.filter(item => item.check === phase).map(item => item.result).at(-1) === 'pass';
}

function validMigrationCounts(counts) {
  return Boolean(counts) && typeof counts === 'object' &&
    Number.isSafeInteger(counts.saas) && counts.saas > 0 &&
    Number.isSafeInteger(counts.backend) && counts.backend > 0;
}

export function buildReceipt({
  identity, refs, finalRefs, startedAt, endedAt, outcome, stack, engine,
  inputs, expectedMigrations = null, checksJsonl, files, evidenceFiles,
}) {
  const boundStack = stack?.run === String(identity.runId) && stack?.attempt === String(identity.attempt);
  const checks = boundStack && Array.isArray(stack?.checks) ? stack.checks : [];
  const checksConsistent = checksJsonl === undefined || (boundStack && checksJsonlMatchesStack(checksJsonl, stack?.checks));
  const independentValid = validMigrationCounts(expectedMigrations);
  const inputsValid = inputs === undefined || validInputs(inputs, refs);
  const inputsMatchExpected = validInputs(inputs, refs) && independentValid &&
    inputs.expectedMigrations.saas === expectedMigrations.saas &&
    inputs.expectedMigrations.backend === expectedMigrations.backend;
  const effectiveMigrations = independentValid ? expectedMigrations : null;
  const binding = {
    runId: identity.runId, attempt: identity.attempt, startedAt, endedAt,
    refs, checks, expectedMigrations: effectiveMigrations,
  };
  const diagnostics = Object.entries(baseline).map(([id, definition]) => evaluate(id, definition, checks, files));
  const assertions = assertionIds.map(id =>
    assertion(id, checks, files, evidenceFiles, binding, checksConsistent, inputsMatchExpected));
  const superseded = validPair(refs) && validPair(finalRefs) && !samePair(refs, finalRefs);
  const failed = !validPair(refs) || !validPair(finalRefs) || !validEngine(engine, refs?.backend?.sha) ||
    outcome !== 'success' || !boundStack || !checksConsistent || !inputsValid || !independentValid || !inputsMatchExpected ||
    stack.outcome !== 'success' || stack.cleanupFailed !== false ||
    !requiredPhases.every(phase => phasePassed(checks, phase)) ||
    diagnostics.some(item => item.status !== 'passed') ||
    assertions.some(item => scenarios[item.id].state === 'runnable' && item.status !== 'passed');
  return { schemaVersion, ...identity, startedAt, endedAt, refs, finalRefs,
    backendImage: engine, diagnostics, assertions, superseded, outcome,
    failurePhase: stack?.failurePhase ?? (failed ? 'inputs-or-finalize' : null),
    conclusion: failed ? 'failed' : superseded ? 'superseded' : 'passed' };
}

export function checkAttempt(run, jobs, checks, attempt) {
  requireFact(run.status === 'completed' && run.conclusion === 'success' && Number.isSafeInteger(run.run_attempt) &&
    attempt >= 1 && attempt <= run.run_attempt, 'workflow run or attempt not successful');
  requireFact(jobs.length === 1 && checks.length === 1, 'unexpected patrol job topology');
  const [job] = jobs;
  const [check] = checks;
  const requiredSteps = [
    'Run isolated patrol',
    'Run business patrol scenarios',
    'Finalize and compare main heads',
    'Archive patrol evidence',
  ];
  requireFact(job.name === 'dual-main-patrol' && job.run_id === run.id && job.run_attempt === attempt &&
    job.head_sha === run.head_sha && job.status === 'completed' && job.conclusion === 'success' &&
    job.runner_group_name === 'GitHub Actions' && job.steps?.every(step => step.conclusion === 'success') &&
    requiredSteps.every(name => job.steps?.some(step => step.name === name)), 'patrol job or step not successful');
  requireFact(check.id === job.id && check.app?.id === 15368 && check.head_sha === run.head_sha &&
    check.name === job.name && check.status === 'completed' && check.conclusion === 'success' &&
    check.details_url === `https://github.com/${repository}/actions/runs/${run.id}/job/${job.id}`, 'unexpected check provenance');
}

export function checkReceipt(receipt, run, artifact, current, now, required) {
  requireFact(receipt.schemaVersion === schemaVersion && receipt.repository === repository &&
    receipt.workflow === workflow && receipt.ref === 'refs/heads/main' && events.includes(receipt.event) &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    run.path === workflow && run.head_branch === 'main' && run.event === receipt.event &&
    run.id === receipt.runId && run.run_attempt === receipt.attempt && sha.test(run.head_sha ?? '') &&
    run.head_sha === receipt.workflowSha, 'receipt does not match GitHub workflow origin');
  requireFact(artifact.name === artifactName(run.id, run.run_attempt) &&
    artifact.expired === false && digest.test(artifact.digest ?? '') &&
    artifact.workflow_run?.id === run.id && artifact.workflow_run?.head_sha === run.head_sha, 'wrong or expired artifact');
  const start = Date.parse(receipt.startedAt);
  const end = Date.parse(receipt.endedAt);
  // GitHub returns whole seconds for run and artifact timestamps.
  const endSecond = Math.floor(end / 1000) * 1000;
  requireFact(Date.parse(run.run_started_at) <= start && start <= end && endSecond <= Date.parse(artifact.created_at) &&
    endSecond <= Date.parse(run.updated_at) && end <= now && now - end < maxAge && end - start <= 45 * 60 * 1000,
    'receipt time outside acceptance window');
  requireFact(receipt.conclusion === 'passed' && receipt.outcome === 'success' && receipt.superseded === false &&
    samePair(receipt.refs, receipt.finalRefs) && samePair(receipt.refs, current) &&
    validEngine(receipt.backendImage, current.backend.sha), 'unsuccessful or stale main pair');
  requireFact(validResults(receipt.diagnostics, Object.keys(baseline)) &&
    receipt.diagnostics.every(result => result.status === 'passed') &&
    validResults(receipt.assertions, assertionIds), 'invalid diagnostic or assertion results');
  requireFact(
    assertionIds.every(id => {
      const item = scenarios[id];
      const row = receipt.assertions.find(entry => entry.id === id);
      if (item?.state === 'runnable') {
        return row?.status === 'passed' &&
          row.source === item.source &&
          Array.isArray(row.cases) &&
          row.cases.length === item.cases.length &&
          item.cases.every((code, idx) => row.cases[idx] === code) &&
          item.evidence.every(path => row.evidence.includes(path));
      }
      if (item?.state === 'blocked') {
        return row?.status === 'blocked' &&
          Array.isArray(row.evidence) && row.evidence.length === 0 &&
          row.reason === item.reason;
      }
      if (item?.state === 'not_implemented') {
        return row?.status === 'not_run' &&
          Array.isArray(row.evidence) && row.evidence.length === 0 &&
          row.reason === item.reason;
      }
      return false;
    }),
    'assertion states do not match scenario registry',
  );
  requireFact(
    required.every(id =>
      scenarios[id]?.state === 'runnable' &&
      receipt.assertions.some(result => result.id === id && result.status === 'passed')),
    'required assertion did not pass',
  );
}

export function checkArchiveEvidence(receipt, files, readEntry, { expectedMigrations = null } = {}) {
  requireFact(files.includes('receipt.json'), 'artifact lacks stack receipt.json');
  requireFact(files.includes('checks.jsonl'), 'artifact lacks checks.jsonl');
  requireFact(files.includes('inputs.json'), 'artifact lacks inputs.json');
  let stack = null;
  try {
    stack = JSON.parse(readEntry('receipt.json'));
  } catch {
    stack = null;
  }
  requireFact(
    stack && stack.run === String(receipt.runId) && stack.attempt === String(receipt.attempt) &&
      stack.outcome === 'success' && stack.cleanupFailed === false && Array.isArray(stack.checks) &&
      requiredPhases.every(phase => phasePassed(stack.checks, phase)),
    'artifact stack receipt is unbound or unsuccessful',
  );
  const checksJsonlText = readEntry('checks.jsonl');
  requireFact(
    checksJsonlMatchesStack(checksJsonlText, stack.checks),
    'artifact checks.jsonl does not match receipt.json checks',
  );
  let inputs = null;
  try {
    inputs = JSON.parse(readEntry('inputs.json'));
  } catch {
    inputs = null;
  }
  requireFact(validInputs(inputs, receipt.refs), 'artifact inputs.json is unbound or lacks expectedMigrations');
  requireFact(
    validMigrationCounts(expectedMigrations) &&
      inputs.expectedMigrations.saas === expectedMigrations.saas &&
      inputs.expectedMigrations.backend === expectedMigrations.backend,
    'artifact expectedMigrations does not match fixed Git trees',
  );
  const requiredFiles = new Set();
  for (const row of [...receipt.diagnostics, ...receipt.assertions]) {
    for (const path of row.evidence) {
      requireFact(files.includes(path), 'artifact lacks assertion evidence');
      requiredFiles.add(path);
    }
  }
  const contents = {};
  for (const path of requiredFiles) {
    const text = readEntry(path);
    requireFact(typeof text === 'string' && text.trim().length > 0, `artifact has empty evidence ${path}`);
    contents[path] = text;
  }
  const binding = {
    runId: receipt.runId,
    attempt: receipt.attempt,
    startedAt: receipt.startedAt,
    endedAt: receipt.endedAt,
    refs: receipt.refs,
    checks: stack.checks,
    expectedMigrations: expectedMigrations ?? inputs.expectedMigrations,
  };
  for (const id of assertionIds) {
    const item = scenarios[id];
    const row = receipt.assertions.find(entry => entry.id === id);
    if (item?.state === 'runnable') {
      requireFact(row?.status === 'passed', `runnable assertion ${id} did not pass`);
      requireFact(item.evidence.every(path => row.evidence.includes(path) && files.includes(path)),
        `artifact lacks runnable evidence for ${id}`);
      requireFact(verifyScenarioEvidence(item, contents, { binding, requireFullPass: true }),
        `artifact lacks valid execution evidence for ${id}`);
    } else if (item?.state === 'blocked') {
      requireFact(row?.status === 'blocked' && Array.isArray(row.evidence) && row.evidence.length === 0 && row.reason === item.reason,
        `blocked assertion ${id} has invalid state`);
    } else if (item?.state === 'not_implemented') {
      requireFact(row?.status === 'not_run' && Array.isArray(row.evidence) && row.evidence.length === 0 && row.reason === item.reason,
        `not_implemented assertion ${id} has invalid state`);
    } else {
      throw new Error(`unknown scenario state for ${id}`);
    }
  }
}

function validResults(results, ids) {
  return Array.isArray(results) && results.length === ids.length &&
    ids.every(id => results.filter(item => item?.id === id).length === 1) &&
    results.every(item => ['passed', 'failed', 'blocked', 'not_run'].includes(item.status) &&
      Array.isArray(item.evidence) && item.evidence.every(path => typeof path === 'string' && evidencePath.test(path)) &&
      (item.status !== 'passed' || item.evidence.length > 0));
}

export function github(path) {
  return JSON.parse(execFileSync('gh', ['api', path], { timeout: 15000, maxBuffer: 1024 * 1024 }));
}

export function readMainPair(api = github) {
  function main(repo) {
    const commit = api(`repos/${repo}/commits/main`);
    const ref = { sha: commit.sha, tree: commit.commit?.tree?.sha };
    requireFact(validRef(ref), 'GitHub main response has invalid SHA or tree');
    return ref;
  }
  return { saas: main(repository), backend: main(backendRepo) };
}

export function readExpectedMigrations(refs, api = github) {
  requireFact(validPair(refs), 'invalid main pair for migration lookup');
  function count(repo, refSha, dir) {
    const tree = api(`repos/${repo}/git/trees/${refSha}:${dir}?recursive=1`);
    requireFact(tree?.truncated === false && Array.isArray(tree.tree), `incomplete migration tree for ${repo}`);
    const total = tree.tree.filter(entry =>
      entry?.type === 'blob' && typeof entry.path === 'string' && entry.path.endsWith('/migration.sql')).length;
    requireFact(Number.isSafeInteger(total) && total > 0, `invalid migration count for ${repo}`);
    return total;
  }
  return {
    saas: count(repository, refs.saas.sha, 'apps/server/prisma/migrations'),
    backend: count(backendRepo, refs.backend.sha, 'packages/db/prisma/migrations'),
  };
}

export function readExpectedMigrationsFromGit(refs, { saasCheckout, engineCheckout }) {
  requireFact(validPair(refs), 'invalid main pair for local migration lookup');
  requireFact(typeof saasCheckout === 'string' && existsSync(saasCheckout) &&
    typeof engineCheckout === 'string' && existsSync(engineCheckout), 'missing fixed Git checkouts');
  function count(checkout, ref, dir) {
    const actualTree = execFileSync('git', ['-C', checkout, 'rev-parse', `${ref.sha}^{tree}`],
      { timeout: 10000, encoding: 'utf8' }).trim();
    requireFact(actualTree === ref.tree, `Git checkout tree mismatch in ${checkout}`);
    const listing = execFileSync('git', ['-C', checkout, 'ls-tree', '-r', '-z', '--name-only', ref.sha, '--', dir],
      { timeout: 10000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' });
    const total = listing.split('\0').filter(line => line.endsWith('/migration.sql')).length;
    requireFact(Number.isSafeInteger(total) && total > 0, `invalid local migration count in ${checkout}`);
    return total;
  }
  return {
    saas: count(saasCheckout, refs.saas, 'apps/server/prisma/migrations'),
    backend: count(engineCheckout, refs.backend, 'packages/db/prisma/migrations'),
  };
}

function writeJson(path, value) {
  writeFileSync(path + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(path + '.tmp', path);
}

function main() {
  const [phase, state, evidence] = process.argv.slice(2);
  const env = process.env;
  const identity = { repository: env.GITHUB_REPOSITORY, ref: env.GITHUB_REF, workflow,
    workflowSha: env.PATROL_WORKFLOW_SHA, runId: Number(env.GITHUB_RUN_ID),
    attempt: Number(env.GITHUB_RUN_ATTEMPT), event: env.GITHUB_EVENT_NAME };
  const read = path => existsSync(path) ? JSON.parse(readFileSync(path)) : null;
  const now = () => new Date().toISOString();
  if (phase === 'resolve') {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeJson(join(state, 'start.json'), { startedAt: now() });
    const refs = readMainPair();
    writeJson(join(state, 'refs.json'), refs);
    appendFileSync(env.GITHUB_OUTPUT,
      `saas_sha=${refs.saas.sha}\nsaas_tree=${refs.saas.tree}\nbackend_sha=${refs.backend.sha}\nbackend_tree=${refs.backend.tree}\n`);
    return;
  }
  requireFact(phase === 'finalize', 'unknown patrol phase');
  mkdirSync(evidence, { recursive: true });
  let finalRefs = null;
  try {
    finalRefs = readMainPair();
  } catch {
    console.error('Could not re-read both main heads');
  }
  const files = readdirSync(evidence).filter(path => evidencePath.test(path));
  const scenarioEvidenceNames = new Set(
    Object.values(scenarios)
      .filter(item => item?.state === 'runnable' && Array.isArray(item.evidence))
      .flatMap(item => item.evidence),
  );
  const evidenceFiles = {};
  for (const name of scenarioEvidenceNames) {
    const filePath = join(evidence, name);
    if (files.includes(name) && existsSync(filePath)) {
      evidenceFiles[name] = readFileSync(filePath, 'utf8');
    }
  }
  const refs = read(join(state, 'refs.json'));
  let expectedMigrations = null;
  if (validPair(refs)) {
    try {
      if (env.SAAS_CHECKOUT && env.ENGINE_CHECKOUT && existsSync(env.SAAS_CHECKOUT) && existsSync(env.ENGINE_CHECKOUT)) {
        expectedMigrations = readExpectedMigrationsFromGit(refs, {
          saasCheckout: env.SAAS_CHECKOUT,
          engineCheckout: env.ENGINE_CHECKOUT,
        });
      } else {
        expectedMigrations = readExpectedMigrations(refs);
      }
    } catch {
      console.error('Could not independently count migrations for fixed main revisions');
    }
  }
  const checksJsonlPath = join(evidence, 'checks.jsonl');
  const checksJsonl = existsSync(checksJsonlPath) ? readFileSync(checksJsonlPath, 'utf8') : '';
  const receipt = buildReceipt({ identity, refs, finalRefs,
    startedAt: read(join(state, 'start.json'))?.startedAt ?? null, endedAt: now(),
    outcome: env.STACK_OUTCOME, stack: read(join(evidence, 'receipt.json')),
    engine: read(join(evidence, 'engine-image.json')),
    inputs: read(join(evidence, 'inputs.json')),
    expectedMigrations,
    checksJsonl,
    files, evidenceFiles });
  writeJson(join(evidence, 'patrol.json'), receipt);
  appendFileSync(env.GITHUB_STEP_SUMMARY, [
    '## 双 main 每日巡检', '', `结论 \`${receipt.conclusion}\` · ${identity.runId}/${identity.attempt}`,
    '', `SaaS \`${receipt.refs?.saas.sha ?? 'unknown'}\` · Backend \`${receipt.refs?.backend.sha ?? 'unknown'}\``,
    '', `Backend ${receipt.backendImage?.source ?? 'unknown'} \`${receipt.backendImage?.digest ?? 'unknown'}\``,
    '', '| 断言 | 结果 | 来源 | 证据 |', '| --- | --- | --- | --- |',
    ...receipt.diagnostics.map(item => `| ${item.id} | ${item.status} | 6a | ${item.evidence.join(', ') || '-'} |`),
    ...receipt.assertions.map(item => `| ${item.id} | ${item.status} | ${item.source ?? '-'} | ${item.evidence.join(', ') || '-'} |`), '',
  ].join('\n'));
  if (receipt.conclusion === 'failed') process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
