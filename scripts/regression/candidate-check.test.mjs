import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyServerOutput, classify, eventIdentity, verifyJourney, fingerprint, checkBuild } from '../candidate-check.mjs';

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
  const ctx = { head, tree, repository: 'backend', runId: 'fresh', artifacts: { apiSha256: 'a'.repeat(64) },
    started: 1000, ended: 6000 };
  const receipt = { schemaVersion: 1, head, tree, repository: ctx.repository, runId: ctx.runId,
    status: 'passed', artifacts: ctx.artifacts, startedAt: new Date(1500).toISOString(),
    finishedAt: new Date(5500).toISOString(),
    passed: ['company-list', 'company-readback', 'tenant-isolation', 'permission-denied', 'write-not-ready'] };
  verifyJourney(receipt, ctx);
  for (const invalid of [{ head: source }, { tree: base }, { runId: 'previous' }, { repository: 'gain-saas' },
    { status: 'skipped' }, { schemaVersion: 2 }, { passed: [] }, { passed: [...receipt.passed.slice(0, 4), 'company-list'] },
    { artifacts: { apiSha256: 'b'.repeat(64) } }, { startedAt: 'unknown' }, { startedAt: new Date(0).toISOString() },
    { finishedAt: new Date(1100).toISOString() }, { finishedAt: new Date(6100).toISOString() }]) {
    assert.throws(() => verifyJourney({ ...receipt, ...invalid }, ctx));
  }
  const web = { ...ctx, repository: 'gain-saas', artifacts: { serverSha256: 'c'.repeat(64), webSha256: 'd'.repeat(64) } };
  const ui = { ...receipt, repository: web.repository, browser: '123.4.5.6',
    artifacts: { ...web.artifacts, servedIndexSha256: web.artifacts.webSha256 },
    passed: ['served-spa', 'anonymous-denied', 'employee-login', 'project-update', 'project-reload', 'logout-denied', 'no-page-errors'] };
  verifyJourney(ui, web);
  assert.throws(() => verifyJourney({ ...ui, artifacts: { ...ui.artifacts, servedIndexSha256: 'b'.repeat(64) } }, web));
  assert.throws(() => verifyJourney({ ...ui, browser: '' }, web));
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
