import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeFloorDiff, formatFinding, loadStructuredWaivers, runFloorGuard } from '../floor-guard.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../floor-guard.mjs', import.meta.url));

function initTempGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'floor-guard-test-'));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('init', '-b', 'main');
  mkdirSync(join(dir, 'apps/server/src'), { recursive: true });
  mkdirSync(join(dir, 'scripts/regression'), { recursive: true });
  mkdirSync(join(dir, 'docs/engineering'), { recursive: true });
  writeFileSync(join(dir, 'apps/server/src/app.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  writeFileSync(
    join(dir, 'scripts/regression/sample.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds', () => {\n  assert.equal(1 + 1, 2);\n  assert.ok(2 > 1);\n});\n",
  );
  writeFileSync(
    join(dir, 'docs/engineering/floor-guard-waivers.json'),
    JSON.stringify({ schemaVersion: 1, waivers: [] }, null, 2) + '\n',
  );
  git('add', '.');
  git('commit', '-m', 'baseline');
  const base = git('rev-parse', 'HEAD');
  return { dir, base, git };
}

test('detects all five floor violations without leaking secret text', () => {
  const sentinelSecret = 'SUPER_SECRET_TOKEN_XYZ_987654';
  const diff = [
    'diff --git a/apps/server/src/bad.ts b/apps/server/src/bad.ts',
    '--- a/apps/server/src/bad.ts',
    '+++ b/apps/server/src/bad.ts',
    '@@ -1,0 +1,4 @@',
    `+const k = "${sentinelSecret}"; // gitleaks:allow`,
    '+/** @ts-nocheck */',
    '+try { doWork(); } catch (e) {}',
    '+function stub() { throw new Error("Not implemented yet"); }',
    'diff --git a/scripts/regression/a.test.mjs b/scripts/regression/a.test.mjs',
    '--- a/scripts/regression/a.test.mjs',
    '+++ b/scripts/regression/a.test.mjs',
    '@@ -1,3 +1,4 @@',
    '-assert.strictEqual(res.status, 200);',
    '-assert.strictEqual(res.body.ok, true);',
    "+test('x', { skip: true }, (t) => { t.skip(); });",
    '+assert.strictEqual(1, 1);',
    'diff --git a/scripts/regression/deleted.test.mjs b/scripts/regression/deleted.test.mjs',
    '--- a/scripts/regression/deleted.test.mjs',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-assert.ok(1);',
  ].join('\n');

  const res = analyzeFloorDiff(diff, { nowDate: '2027-01-01' });
  assert.equal(res.ok, false);
  const rules = new Set(res.findings.map((f) => f.rule));
  assert.ok(rules.has('silenced-checker'));
  assert.ok(rules.has('unfinished-work'));
  assert.ok(rules.has('test-made-easier'));
  assert.ok(rules.has('trivial-assertion'));
  assert.ok(rules.has('test-deleted'));
  assert.ok(rules.has('assertion-count-decreased'));

  const serialized = JSON.stringify(res) + '\n' + res.findings.map(formatFinding).join('\n');
  assert.equal(serialized.includes(sentinelSecret), false);
});

test('allows legitimate assertion upgrades, commented catches, and +++i inside hunks', () => {
  const diff = [
    'diff --git a/apps/server/src/ok.ts b/apps/server/src/ok.ts',
    '--- a/apps/server/src/ok.ts',
    '+++ b/apps/server/src/ok.ts',
    '@@ -1,1 +1,3 @@',
    '+let i = 0;',
    '+++i;',
    '+try { parse(); } catch { /* ignore malformed optional input */ }',
    'diff --git a/scripts/regression/sample.test.mjs b/scripts/regression/sample.test.mjs',
    '--- a/scripts/regression/sample.test.mjs',
    '+++ b/scripts/regression/sample.test.mjs',
    '@@ -4,1 +4,1 @@',
    '-assert.equal(1 + 1, 2);',
    '+assert.strictEqual(1 + 1, 2);',
  ].join('\n');

  const res = analyzeFloorDiff(diff, { nowDate: '2027-01-01' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.findings, []);
});

test('real git repo: catches untracked suppression, deleted test, node:test skip, and honors valid structured waiver', () => {
  const { dir, base } = initTempGitRepo();
  try {
    // 1. Clean baseline -> exit 0
    const clean = runFloorGuard({ root: dir, base, policyPath: 'docs/engineering/floor-guard-waivers.json', nowDate: '2027-01-01' });
    assert.equal(clean.exitCode, 0);

    // 2. Untracked file with eslint-disable -> exit 1
    writeFileSync(join(dir, 'apps/server/src/new-file.ts'), '// eslint-disable-next-line\nexport const x = 1;\n');
    const untracked = runFloorGuard({ root: dir, base, policyPath: 'docs/engineering/floor-guard-waivers.json', nowDate: '2027-01-01' });
    assert.equal(untracked.exitCode, 1);
    assert.equal(untracked.findings[0].rule, 'silenced-checker');
    assert.equal(untracked.findings[0].file, 'apps/server/src/new-file.ts');

    // 3. Active structured waiver exempts exact rule+path -> exit 0
    writeFileSync(
      join(dir, 'docs/engineering/floor-guard-waivers.json'),
      JSON.stringify({
        schemaVersion: 1,
        waivers: [
          { rule: 'silenced-checker', path: 'apps/server/src/new-file.ts', owner: 'xin', reason: 'generated boundary', sunset: '2027-03-01' },
        ],
      }),
    );
    const waived = runFloorGuard({ root: dir, base, policyPath: 'docs/engineering/floor-guard-waivers.json', nowDate: '2027-01-01' });
    assert.equal(waived.exitCode, 0);

    // 4. Expired waiver triggers exit 1 (waiver-expired + silenced-checker)
    const expired = runFloorGuard({ root: dir, base, policyPath: 'docs/engineering/floor-guard-waivers.json', nowDate: '2027-04-01' });
    assert.equal(expired.exitCode, 1);
    assert.ok(expired.findings.some((f) => f.rule === 'waiver-expired'));

    // 5. Deleting a tracked test file triggers test-deleted
    unlinkSync(join(dir, 'scripts/regression/sample.test.mjs'));
    const deleted = runFloorGuard({ root: dir, base, policyPath: 'docs/engineering/floor-guard-waivers.json', nowDate: '2027-01-01' });
    assert.equal(deleted.exitCode, 1);
    assert.ok(deleted.findings.some((f) => f.rule === 'test-deleted' && f.file === 'scripts/regression/sample.test.mjs'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('strict 3-state exit 2 on invalid baseline, malformed waiver JSON, or invalid CLI flags', () => {
  const { dir, base } = initTempGitRepo();
  try {
    // Bad base SHA -> exit 2
    const badBase = runFloorGuard({ root: dir, base: 'not-a-sha' });
    assert.equal(badBase.exitCode, 2);

    // Non-existent 40-hex SHA -> exit 2
    const missingSha = runFloorGuard({ root: dir, base: '0'.repeat(40) });
    assert.equal(missingSha.exitCode, 2);

    // Malformed waiver policy -> exit 2
    const badWaiverPath = join(dir, 'docs/engineering/bad-waivers.json');
    writeFileSync(badWaiverPath, '{"schemaVersion": 1, "waivers": [{"rule": "silenced-checker", "path": "../escape", "owner": "x", "reason": "y", "sunset": "2027-02-30"}]}');
    const wRes = loadStructuredWaivers(badWaiverPath);
    assert.equal(wRes.ok, false);
    const badPolicy = runFloorGuard({ root: dir, base, policyPath: 'docs/engineering/bad-waivers.json' });
    assert.equal(badPolicy.exitCode, 2);

    // CLI invocation with missing base -> exit 2
    const cli = spawnSync(process.execPath, [SCRIPT_PATH, '--unknown-flag'], { encoding: 'utf8' });
    assert.equal(cli.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
