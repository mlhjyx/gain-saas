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

function assertion(id, checks, files, evidenceFiles, binding) {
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
    const phaseName = item.phase ?? 'scenarios';
    const scenariosAttempted = checks.some(entry =>
      entry.check === phaseName || entry.check === 'scenarios' || entry.check === `scenario-${item.driver}`);
    const passed = evaluated.status === 'passed' && contentOk;
    const status = passed
      ? 'passed'
      : (scenariosAttempted || evaluated.status === 'failed' || evaluated.evidence.length > 0 ? 'failed' : 'not_run');
    return { id, status, source: item.source, cases: item.cases, evidence: evaluated.evidence };
  }
  requireFact(['blocked', 'not_implemented'].includes(item?.state) && item.reason, `invalid scenario ${id}`);
  return { id, status: item.state === 'blocked' ? 'blocked' : 'not_run', evidence: [], reason: item.reason };
}

const requiredPhases = ['prepare', 'build', 'migrate', 'run', 'scenarios', 'business-scenarios'];

function phasePassed(checks, phase) {
  return checks.filter(item => item.check === phase).map(item => item.result).at(-1) === 'pass';
}

export function buildReceipt({ identity, refs, finalRefs, startedAt, endedAt, outcome, stack, engine, files, evidenceFiles }) {
  const boundStack = stack?.run === String(identity.runId) && stack?.attempt === String(identity.attempt);
  const checks = boundStack && Array.isArray(stack?.checks) ? stack.checks : [];
  const binding = { runId: identity.runId, attempt: identity.attempt, startedAt, endedAt, refs, checks };
  const diagnostics = Object.entries(baseline).map(([id, definition]) => evaluate(id, definition, checks, files));
  const assertions = assertionIds.map(id => assertion(id, checks, files, evidenceFiles, binding));
  const superseded = validPair(refs) && validPair(finalRefs) && !samePair(refs, finalRefs);
  const failed = !validPair(refs) || !validPair(finalRefs) || !validEngine(engine, refs?.backend?.sha) ||
    outcome !== 'success' || !boundStack || stack.outcome !== 'success' || stack.cleanupFailed !== false ||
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
      if (item?.state !== 'runnable') return true;
      const row = receipt.assertions.find(entry => entry.id === id);
      return row?.status === 'passed' &&
        row.source === item.source &&
        Array.isArray(row.cases) &&
        row.cases.length === item.cases.length &&
        item.cases.every((code, idx) => row.cases[idx] === code) &&
        item.evidence.every(path => row.evidence.includes(path));
    }),
    'runnable assertion did not pass with required evidence',
  );
  requireFact(required.every(id => receipt.assertions.some(result => result.id === id && result.status === 'passed')),
    'required assertion did not pass');
}

export function checkArchiveEvidence(receipt, files, readEntry) {
  requireFact(files.includes('receipt.json'), 'artifact lacks stack receipt.json');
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
  };
  for (const id of assertionIds) {
    const item = scenarios[id];
    if (item?.state !== 'runnable') continue;
    const row = receipt.assertions.find(entry => entry.id === id);
    requireFact(row?.status === 'passed', `runnable assertion ${id} did not pass`);
    requireFact(item.evidence.every(path => row.evidence.includes(path) && files.includes(path)),
      `artifact lacks runnable evidence for ${id}`);
    requireFact(verifyScenarioEvidence(item, contents, { binding, requireFullPass: true }),
      `artifact lacks valid execution evidence for ${id}`);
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
  const receipt = buildReceipt({ identity, refs: read(join(state, 'refs.json')), finalRefs,
    startedAt: read(join(state, 'start.json'))?.startedAt ?? null, endedAt: now(),
    outcome: env.STACK_OUTCOME, stack: read(join(evidence, 'receipt.json')),
    engine: read(join(evidence, 'engine-image.json')),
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
