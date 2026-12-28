// CI checks integration. Only an explicit local full run executes the fixed regression.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const commit = /^[0-9a-f]{40}$/u;
const profile = {
  repository: 'gain-saas', suite: 'candidate-e2e',
  entries: { serverSha256: 'apps/server/dist/main.js', webSha256: 'apps/web/dist/index.html' },
  required: ['served-spa', 'anonymous-denied', 'employee-login', 'project-update', 'project-reload', 'logout-denied', 'no-page-errors'],
};

export function classify(paths) {
  const prose = path => /^(?:README|CHANGELOG|docs\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*)\.md$/u.test(path) &&
    !/(?:^|[\/_-])(?:ai-workflow|agents?|api|metrics|contracts?|governance|skills?|hooks?|instructions?|prompts?|polic(?:y|ies)|rules?)(?:[\/_.-]|$)/iu.test(path);
  return paths.length && paths.every(prose) ? 'documentation' : 'runtime';
}

// Count both sides of a rename, including staged changes already undone in the worktree.
export function changedPaths(git, base) {
  const files = new Set();
  for (const args of [
    ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'],
    ['diff', '--cached', '--no-renames', '--name-only', '-z', base, '--'],
    ['diff', '--no-renames', '--name-only', '-z', base, '--'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ]) {
    for (const file of git(...args).split('\0')) if (file) files.add(file);
  }
  return files;
}

export function executionPlan(paths, mode) {
  assert.ok(['ci', 'candidate', 'full'].includes(mode), 'unknown verification mode');
  // Only changes confined to a single UI package can omit server regressions.
  if (mode === 'ci') {
    for (const app of ['web', 'admin-web']) {
      if (paths.length && paths.every(path => path.startsWith(`apps/${app}/src/`) &&
          !/[\r\n]/u.test(path) && /\.(?:vue|ts|tsx|js|css|scss|less)$/u.test(path))) {
        return { scope: app, journey: false };
      }
    }
  }
  const scope = classify(paths);
  return { scope, journey: scope === 'runtime' && mode === 'full' };
}

export function eventIdentity(event, env, head, parents) {
  assert.match(head, commit);
  assert.equal(env.GITHUB_SHA, head, 'checkout differs from this workflow run');
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    const pr = event.number;
    const { base, head: source } = event.pull_request;
    assert.ok(Number.isSafeInteger(pr) && pr > 0);
    assert.equal(env.GITHUB_REF, 'refs/pull/' + pr + '/merge');
    assert.match(base.sha, commit);
    assert.match(source.sha, commit);
    assert.deepEqual(parents, [base.sha, source.sha], 'unexpected base or PR revision');
    return { pr, base: base.sha, source: source.sha };
  }
  assert.equal(env.GITHUB_EVENT_NAME, 'push');
  assert.equal(env.GITHUB_REF, 'refs/heads/main');
  assert.equal(event.after, head);
  assert.match(event.before, commit);
  return { base: event.before, source: head, pr: null };
}

const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');

// Include lazy chunks, server modules and assets, not just the launcher.
export function fingerprint(dir, inspectFile) {
  const files = [];
  function visit(relative) {
    const path = join(dir, relative);
    const kind = lstatSync(path);
    if (kind.isDirectory()) {
      for (const child of readdirSync(path).sort()) visit(join(relative, child));
    } else {
      assert.ok(kind.isFile(), 'unexpected artifact type');
      inspectFile?.(path, kind);
      files.push([relative, hash(path)]);
    }
  }
  visit('');
  assert.ok(files.length, 'empty build directory');
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

// tsc leaves orphaned outputs when a source disappears. Use the server package's
// own compiler and include/exclude rules; never remove files from a reused checkout.
export function verifyServerOutput(config, started) {
  const ts = createRequire(join(root, 'apps/server/package.json'))('typescript');
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw new Error(String(d.messageText)); },
  });
  assert.ok(parsed && !parsed.errors.length && parsed.options.outDir, 'cannot determine server output');
  const expected = new Set(parsed.fileNames.flatMap(source =>
    ts.getOutputFileNames(parsed, source, !ts.sys.useCaseSensitiveFileNames)));
  const digest = fingerprint(parsed.options.outDir, (path, stat) => {
    assert.ok(expected.delete(path), 'unexpected server output; use a fresh worktree: ' + path);
    assert.ok(stat.mtimeMs >= started, 'server module predates build: ' + path);
  });
  assert.equal(expected.size, 0, 'missing server output: ' + [...expected].slice(0, 3).join(', '));
  return digest;
}

export function verifyJourney(result, expected) {
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.status, 'passed');
  for (const key of ['repository', 'runId', 'head', 'tree']) assert.equal(result[key], expected[key], key);
  assert.equal(expected.repository, profile.repository, 'wrong candidate repository');
  assert.deepEqual(result.passed, profile.required, 'missing or unexpected acceptance checks');
  const artifacts = { ...expected.artifacts };
  assert.match(result.browser, /^\d+(?:\.\d+){1,4}$/u);
  artifacts.servedIndexSha256 = artifacts.webSha256;
  assert.deepEqual(result.artifacts, artifacts, 'application bytes do not match the tested build');
  const start = Date.parse(result.startedAt);
  const end = Date.parse(result.finishedAt);
  assert.ok(start >= expected.started && end >= start && end <= expected.ended, 'invalid run window');
}

export function checkBuild(initial, current, entries, started) {
  assert.deepEqual(current, initial, 'candidate changed while building');
  for (const [entry, emitted] of Object.entries(entries)) {
    assert.ok(emitted >= started, 'old build output: ' + entry);
  }
}

function build(scope) {
  const pnpm = (...args) => execFileSync('pnpm', args, { cwd: root, stdio: 'inherit', timeout: 420_000 });
  if (scope === 'web') return pnpm('--fail-if-no-match', '--filter', '@gain-saas/shared', '--filter', '@vben/web-antd', 'run', 'build');
  if (scope === 'admin-web') return pnpm('--fail-if-no-match', '--filter', '@gain-saas/admin-web', 'run', 'build');
  pnpm('--fail-if-no-match', '--filter', '@gain-saas/server', 'db:generate');
  pnpm('build');
}

async function check() {
  const { values } = parseArgs({ options: { ci: { type: 'boolean' }, base: { type: 'string' }, 'build-only': { type: 'boolean' } } });
  const env = process.env;
  assert.ok(Boolean(values.ci) !== Boolean(values.base), 'pass --ci or --base <sha>');
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'))).name, 'gain-saas', 'wrong project');
  const mode = values.ci ? 'ci' : values['build-only'] ? 'candidate' : 'full';
  const snapshot = () => ({
    head: git('rev-parse', 'HEAD').trim(),
    tree: git('rev-parse', 'HEAD^{tree}').trim(),
    dirty: Boolean(git('status', '--porcelain=v1', '-z', '--untracked-files=normal')) ||
      git('ls-files', '-v', '-z').split('\0').some(entry => entry && !entry.startsWith('H ')),
  });
  const initial = snapshot();
  const pair = values.ci
    ? eventIdentity(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH)), env, initial.head,
      git('show', '-s', '--format=%P', 'HEAD').trim().split(' '))
    : { base: values.base, source: initial.head, pr: null };
  assert.match(pair.base, commit);
  if (values.ci) assert.ok(!initial.dirty, 'candidate checkout is dirty');
  else assert.ok(!git('ls-files', '-v', '-z').split('\0').some(entry => entry && !entry.startsWith('H ')),
    'candidate contains hidden or unmerged paths');
  const paths = /^0+$/u.test(pair.base) ? [] : [...changedPaths(git, pair.base)];
  const { scope, journey } = executionPlan(paths, mode);
  const runId = randomUUID();
  const report = {
    schema: 'gainos-candidate/v1', repository: profile.repository, ...pair, ...initial, scope, mode, runId,
    workflow: values.ci ? [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT] : null,
    environment: [process.platform, process.arch, process.version], status: initial.dirty ? 'draft' : 'documentation',
  };
  if (scope !== 'documentation') {
    const entries = scope === 'web' ? [['webSha256', profile.entries.webSha256]]
      : scope === 'admin-web' ? [['adminSha256', 'apps/admin-web/dist/index.html']]
      : Object.entries(profile.entries);
    if (values.ci) {
      for (const [, path] of entries) assert.ok(!existsSync(join(root, path)), 'CI needs a clean build directory');
    }
    const started = Date.now();
    build(scope);
    checkBuild(initial, snapshot(), Object.fromEntries(entries.map(([key, path]) =>
      [key, lstatSync(join(root, path)).mtimeMs])), started);
    report.buildStarted = new Date(started).toISOString();
    report.builtAt = new Date().toISOString();
    const outputs = () => Object.fromEntries(entries.map(([k, path]) =>
      [k, k === 'serverSha256' ? verifyServerOutput(join(root, 'apps/server/tsconfig.json'), started)
        : fingerprint(resolve(root, path, '..'))]));
    report.bundles = outputs();
    report.status = initial.dirty ? 'draft' : 'built';
    if (journey) {
      const artifacts = Object.fromEntries(entries.map(([k, path]) => [k, hash(join(root, path))]));
      const temp = mkdtempSync(join(tmpdir(), 'candidate-journey-'));
      const receipt = join(temp, 'result.json');
      const journeyStart = Date.now();
      try {
        execFileSync(process.execPath, ['--test', 'scripts/regression/' + profile.suite + '.test.mjs'], {
          cwd: root, stdio: ['ignore', 'inherit', 'inherit'], timeout: 300_000,
          env: { ...env, CANDIDATE_RUN_ID: runId, CANDIDATE_E2E_RECEIPT: receipt },
        });
        const result = JSON.parse(readFileSync(receipt, 'utf8'));
        verifyJourney(result, { ...initial, runId, repository: profile.repository, artifacts, started: journeyStart, ended: Date.now() });
        assert.deepEqual(outputs(), report.bundles, 'artifacts changed during the journey');
        report.journey = result;
        report.status = initial.dirty ? 'draft' : 'passed';
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  }
  assert.deepEqual(snapshot(), initial, 'candidate changed during verification');
  const json = JSON.stringify(report);
  console.log('CANDIDATE_CHECK=' + json);
  if (values.ci) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, '### Candidate verification\n\n~~~json\n' + json + '\n~~~\n');
    appendFileSync(env.GITHUB_OUTPUT, 'checked_sha=' + report.head + '\nscope=' + scope + '\n');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await check();
