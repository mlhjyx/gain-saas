import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verifyServerOutput, classify, executionPlan, eventIdentity, verifyJourney, fingerprint, checkBuild } from '../candidate-check.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const tree = 'd'.repeat(40);
const source = 'e'.repeat(40);
const merge = { number: 9, pull_request: { base: { sha: base }, head: { sha: source } } };
const runner = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: head, GITHUB_REF: 'refs/pull/9/merge' };

test('only non-runtime documentation can skip a candidate deployment', () => {
  assert.equal(classify(['README.md', 'docs/guide/intro.md']), 'documentation');
  for (const changed of [[], ['AGENTS.md'], ['docs/engineering/ai-workflow.md'], ['.agents/hooks.json'],
    ['apps/web/README.md'], ['docs/build.js'], ['docs/policy.md'], ['docs/rules/merge.md'], ['docs/release-policy.md'], ['.github/workflows/ci.yml'], ['docs/guide.md', 'apps/api/index.ts'],
    ['docs/feature.md\napp.ts'], ['docs/skills/feature/SKILL.md'], ['pnpm-lock.yaml']]) {
    assert.equal(classify(changed), 'runtime');
  }
});

test('the runner merge must pair this exact base and pull-request revision', () => {
  const resolve = (event, env, parents) => eventIdentity(event, env, head, parents);
  assert.deepEqual(resolve(merge, runner, [base, source]), { base, source, pr: 9 });
  for (const parents of [[], [base], [source, base], [base, head], [base, source, head]]) {
    assert.throws(() => resolve(merge, runner, parents));
  }
  for (const override of [{ GITHUB_REF: 'refs/pull/8/merge' }, { GITHUB_SHA: source }, { GITHUB_EVENT_NAME: 'unknown' }]) {
    assert.throws(() => resolve(merge, { ...runner, ...override }, [base, source]));
  }
  const env = { ...runner, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
  assert.deepEqual(resolve({ before: base, after: head }, env, [base]), { base, source: head, pr: null });
  assert.throws(() => resolve({ before: base, after: source }, env, [base]));
});

test('a successful process cannot substitute a prior or incomplete journey', () => {
  const ctx = { head, tree, repository: 'gain-saas', runId: 'fresh', artifacts: { serverSha256: 'a'.repeat(64), webSha256: 'c'.repeat(64) },
    started: 1000, ended: 6000 };
  const receipt = { schemaVersion: 1, head, tree, repository: ctx.repository, runId: ctx.runId,
    status: 'passed', browser: '123.4.5.6', artifacts: { ...ctx.artifacts, servedIndexSha256: ctx.artifacts.webSha256 }, startedAt: new Date(1500).toISOString(),
    finishedAt: new Date(5500).toISOString(),
    passed: ['served-spa', 'anonymous-denied', 'employee-login', 'project-update', 'project-reload', 'logout-denied', 'no-page-errors'] };
  verifyJourney(receipt, ctx);
  for (const invalid of [{ head: source }, { tree: base }, { runId: 'previous' }, { repository: 'backend' },
    { status: 'skipped' }, { schemaVersion: 2 }, { passed: [] }, { passed: [...receipt.passed.slice(0, -1), 'employee-login'] },
    { artifacts: { serverSha256: 'b'.repeat(64) } }, { startedAt: 'unknown' }, { startedAt: new Date(0).toISOString() },
    { finishedAt: new Date(1100).toISOString() }, { finishedAt: new Date(6100).toISOString() }]) {
    assert.throws(() => verifyJourney({ ...receipt, ...invalid }, ctx));
  }
  assert.throws(() => verifyJourney({ ...receipt, artifacts: { ...receipt.artifacts, servedIndexSha256: 'b'.repeat(64) } }, ctx));
  assert.throws(() => verifyJourney({ ...receipt, browser: '' }, ctx));
});

test('changes in a nested bundle invalidate an unchanged entrypoint', t => {
  const root = mkdtempSync(join(tmpdir(), 'candidate-fingerprint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'chunks'));
  writeFileSync(join(root, 'main.js'), 'unchanged');
  writeFileSync(join(root, 'chunks', 'a.js'), 'one');
  const first = fingerprint(root);
  writeFileSync(join(root, 'chunks', 'a.js'), 'two');
  assert.notEqual(first, fingerprint(root));
});

test('a changed checkout or pre-existing output cannot satisfy a new build', () => {
  const initial = { head, tree, dirty: false };
  checkBuild(initial, { ...initial }, { app: 1200 }, 1100);
  assert.throws(() => checkBuild(initial, { ...initial, head: source }, { app: 1200 }, 1100));
  assert.throws(() => checkBuild(initial, { ...initial, dirty: true }, { app: 1200 }, 1100));
  assert.throws(() => checkBuild(initial, initial, { app: 1200, web: 990 }, 1100));
});

test('server output must match the package compiler and this build, including nested modules', t => {
  const path = mkdtempSync(join(tmpdir(), 'server-output-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  mkdirSync(join(path, 'src'));
  mkdirSync(join(path, 'dist'));
  const config = join(path, 'tsconfig.json');
  writeFileSync(config, JSON.stringify({
    compilerOptions: { rootDir: 'src', outDir: 'dist', types: [] }, include: ['src'], exclude: ['src/archive.ts'],
  }));
  writeFileSync(join(path, 'src/main.ts'), 'export const a = 1;');
  writeFileSync(join(path, 'src/archive.ts'), 'export const archived = true;');
  writeFileSync(join(path, 'dist/main.js'), 'exports.a = 1;');
  verifyServerOutput(config, 0);
  assert.throws(() => verifyServerOutput(config, Date.now() + 5000), /predates/u);
  writeFileSync(join(path, 'src/next.ts'), 'export const b = 2;');
  assert.throws(() => verifyServerOutput(config, 0), /missing/u);
  writeFileSync(join(path, 'dist/next.js'), 'exports.b = 2;');
  verifyServerOutput(config, 0);
  writeFileSync(join(path, 'dist/archive.js'), 'exports.archived = true;');
  assert.throws(() => verifyServerOutput(config, 0), /unexpected/u);
});

test('plan before building and distinguish a compiled artifact from a business result', () => {
  for (const mode of ['ci', 'candidate', 'full']) {
    assert.deepEqual(executionPlan(['docs/guide/intro.md'], mode), { scope: 'documentation', journey: false });
  }
  for (const paths of [[], ['scripts/check.mjs'], ['AGENTS.md'], ['docs/skills.md'], ['docs/governance/ci-baselines/test.json'],
    ['README.md', 'packages/shared/index.ts'], ['.github/workflows/ci.yml'], ['pnpm-lock.yaml']]) {
    assert.deepEqual(executionPlan(paths, 'ci'), { scope: 'runtime', journey: false });
    assert.deepEqual(executionPlan(paths, 'candidate'), { scope: 'runtime', journey: false });
    assert.deepEqual(executionPlan(paths, 'full'), { scope: 'runtime', journey: true });
  }
  assert.throws(() => executionPlan([], 'typo'));
});

test('only a single frontend source tree takes the smaller hosted path', () => {
  for (const scope of ['web', 'admin-web']) {
    const files = [`apps/${scope}/src/views/客户 详情.vue`, `apps/${scope}/src/theme.css`];
    assert.deepEqual(executionPlan(files, 'ci'), { scope, journey: false });
    assert.deepEqual(executionPlan(files, 'candidate'), { scope: 'runtime', journey: false });
    assert.deepEqual(executionPlan(files, 'full'), { scope: 'runtime', journey: true });
    for (const other of ['apps/web/vite.config.ts', 'packages/shared/src/index.ts', 'apps/server/src/api.ts',
      'apps/admin-web/src/main.tsx', 'pnpm-lock.yaml', 'apps/web/src/ui.vue\n']) {
      const mixed = [...files, other, 'apps/web/src/main.ts'];
      assert.equal(executionPlan(mixed, 'ci').scope, 'runtime');
    }
  }
});

test('machine-checked documentation and agent instructions are not prose-only changes', () => {
  for (const path of ['docs/api/cooperation-intents.md', 'docs/metrics/metric-dictionary.md',
    'docs/metrics/frame-registry.md', 'docs/governance/checks.md', 'docs/agent.md', 'docs/contracts/schema.md']) {
    assert.equal(executionPlan([path], 'ci').scope, 'runtime', path);
    assert.equal(executionPlan(['README.md', path], 'full').journey, true, path);
  }
});

test('repo hooks avoid hardcoded personal runtime paths and stop-hook skips clean trees without writing receipts', t => {
  const repoRoot = resolve(import.meta.dirname, '../..');
  for (const hookRel of ['.codex/hooks.json', '.agents/hooks.json']) {
    const body = readFileSync(join(repoRoot, hookRel), 'utf8');
    assert.doesNotMatch(body, /(?:\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|\/root\/|\$HOME\/\.fnm\/node-versions\/)/);
  }
  const tmpRepo = mkdtempSync(join(tmpdir(), 'stop-hook-repo-'));
  const receipts = mkdtempSync(join(tmpdir(), 'stop-hook-receipts-'));
  t.after(() => { rmSync(tmpRepo, { recursive: true, force: true }); rmSync(receipts, { recursive: true, force: true }); });
  mkdirSync(join(tmpRepo, 'scripts'), { recursive: true });
  writeFileSync(join(tmpRepo, 'package.json'), JSON.stringify({ name: 'gain-saas' }));
  for (const s of ['agent-stop-hook.mjs', 'agent-check.mjs', 'candidate-check.mjs']) {
    copyFileSync(join(repoRoot, 'scripts', s), join(tmpRepo, 'scripts', s));
  }
  execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
  execFileSync('git', ['add', '.'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmpRepo });

  // Clean tree: zero receipt files written for both Codex and Antigravity
  const cleanCodex = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs'), '--codex'], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false }),
  });
  assert.equal(cleanCodex.status, 0);
  assert.deepEqual(JSON.parse(cleanCodex.stdout), {});
  assert.equal(readdirSync(receipts).length, 0);

  const cleanAgy = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs')], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hookEventName: 'Stop', continuationActive: false, fullyIdle: true, terminationReason: 'NO_TOOL_CALL', executionNum: 0 }),
  });
  assert.equal(cleanAgy.status, 0);
  assert.equal(JSON.parse(cleanAgy.stdout).decision, 'stop');
  assert.equal(readdirSync(receipts).length, 0);

  // Dirty broken JS: first Stop blocks once and writes receipt; second Stop does not loop
  writeFileSync(join(tmpRepo, 'broken.mjs'), 'export const = ;\n');
  const firstFail = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs'), '--codex'], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false }),
  });
  assert.equal(firstFail.status, 0);
  assert.equal(JSON.parse(firstFail.stdout).decision, 'block');
  assert.equal(readdirSync(receipts).length, 1);

  const secondFail = spawnSync(process.execPath, [join(tmpRepo, 'scripts/agent-stop-hook.mjs'), '--codex'], {
    cwd: tmpRepo, encoding: 'utf8',
    env: { ...process.env, AGENT_CHECK_RECEIPT_DIR: receipts },
    input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: true }),
  });
  assert.equal(secondFail.status, 0);
  assert.equal(JSON.parse(secondFail.stdout).decision, undefined);
});

test('spdx license scanner handles plural licenses arrays, parenthesized AND/OR precedence, dual fields, BSL-1.0, and devOnly waivers', async () => {
  const { extractLicenseExpr, isDisallowedSpdx, scanPnpmLicenses } = await import('../spdx-license-check.mjs');
  assert.equal(extractLicenseExpr({ licenses: [{ type: 'ODbL-1.0' }] }), 'ODbL-1.0');
  assert.equal(extractLicenseExpr({ license: 'MIT', licenses: [{ type: 'ODbL-1.0' }] }), '(MIT) AND (ODbL-1.0)');
  assert.equal(isDisallowedSpdx(extractLicenseExpr({ license: 'MIT', licenses: [{ type: 'ODbL-1.0' }] })), true);
  assert.equal(isDisallowedSpdx(extractLicenseExpr({ license: 'MIT', licenses: ['MIT OR Apache-2.0', 'GPL-3.0-only'] })), true);
  assert.equal(isDisallowedSpdx(extractLicenseExpr({ licenses: [{ type: 'MIT OR Apache-2.0' }, { type: 'GPL-3.0-only' }] })), true);
  assert.equal(isDisallowedSpdx('ODbL-1.0'), true);
  assert.equal(isDisallowedSpdx('AGPL-3.0-only'), true);
  assert.equal(isDisallowedSpdx('BUSL-1.1'), true);
  assert.equal(isDisallowedSpdx('CC-BY-SA-4.0'), true);
  assert.equal(isDisallowedSpdx('BSL-1.0'), false);
  assert.equal(isDisallowedSpdx('(MIT OR GPL-2.0)'), false);
  assert.equal(isDisallowedSpdx('(MIT AND GPL-2.0)'), true);
  assert.equal(isDisallowedSpdx('GPL-3.0-only AND (MIT OR Apache-2.0)'), true);
  assert.equal(isDisallowedSpdx('(MIT OR Apache-2.0) AND GPL-3.0-only'), true);
  assert.equal(isDisallowedSpdx('(MIT AND GPL-3.0-only) OR Apache-2.0'), false);

  const tmp = mkdtempSync(join(tmpdir(), 'spdx-scan-'));
  const pkgDir = join(tmp, 'node_modules', '.pnpm', 'world-countries@5.1.0', 'node_modules', 'world-countries');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: 'world-countries', version: '5.1.0', licenses: [{ type: 'ODbL-1.0' }],
  }));
  assert.equal(scanPnpmLicenses(tmp, {}).length, 1);
  assert.equal(scanPnpmLicenses(tmp, { 'world-countries@5.1.0': { license: 'ODbL-1.0' } }).length, 0);

  mkdirSync(join(tmp, 'apps', 'server'), { recursive: true });
  writeFileSync(join(tmp, 'apps', 'server', 'package.json'), JSON.stringify({
    name: 'server', dependencies: { 'commitlint-plugin-function-rules': '5.0.1' },
  }));
  const devOnlyViol = scanPnpmLicenses(
    tmp,
    { 'commitlint-plugin-function-rules@5.0.1': { license: 'GPL-3.0-or-later', devOnly: true, allowedPackageJsons: ['packages/vben/internal/lint-configs/commitlint-config/package.json'] } },
    ['apps/server/package.json'],
  );
  assert.equal(devOnlyViol.some(v => v.reason?.includes('forbidden in apps/server/package.json')), true);
});

test('check-repository rejects orphan scripts/regression/*.test.mjs not executed in ci.yml', () => {
  const tmpRepo = mkdtempSync(join(tmpdir(), 'orphan-ci-guard-'));
  mkdirSync(join(tmpRepo, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(tmpRepo, 'scripts', 'regression'), { recursive: true });
  writeFileSync(join(tmpRepo, 'scripts', 'check-repository.mjs'), readFileSync(new URL('../check-repository.mjs', import.meta.url)));
  writeFileSync(join(tmpRepo, 'scripts', 'spdx-license-check.mjs'), readFileSync(new URL('../spdx-license-check.mjs', import.meta.url)));
  writeFileSync(join(tmpRepo, 'scripts', 'floor-guard.mjs'), readFileSync(new URL('../floor-guard.mjs', import.meta.url)));
  writeFileSync(join(tmpRepo, 'scripts', 'regression', 'candidate-e2e.test.mjs'), '// local-only\n');
  writeFileSync(join(tmpRepo, 'scripts', 'regression', 'wired.test.mjs'), '// wired\n');
  writeFileSync(join(tmpRepo, 'scripts', 'regression', 'orphan.test.mjs'), '// unwired\n');
  writeFileSync(join(tmpRepo, '.github', 'workflows', 'ci.yml'), [
    'jobs:',
    '  build:',
    '    steps:',
    '      - run: |',
    '          # scripts/regression/orphan.test.mjs (comment only must not count)',
    '          node --test scripts/regression/wired.test.mjs',
  ].join('\n') + '\n');
  execFileSync('git', ['init', '-q'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
  execFileSync('git', ['add', '.'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: tmpRepo });
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim();

  const bad = spawnSync(process.execPath, [join(tmpRepo, 'scripts/check-repository.mjs'), base], { cwd: tmpRepo, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /scripts\/regression\/orphan\.test\.mjs: orphan regression test is not executed/);
  assert.doesNotMatch(bad.stderr, /candidate-e2e\.test\.mjs/);

  writeFileSync(join(tmpRepo, '.github', 'workflows', 'ci.yml'), [
    'jobs:',
    '  build:',
    '    steps:',
    '      - run: |',
    '          node --test scripts/regression/wired.test.mjs scripts/regression/orphan.test.mjs',
  ].join('\n') + '\n');
  const good = spawnSync(process.execPath, [join(tmpRepo, 'scripts/check-repository.mjs'), base], { cwd: tmpRepo, encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
});
