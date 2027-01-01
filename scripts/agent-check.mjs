import { changedPaths, classify as candidateScope } from './candidate-check.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
// A checkout or linked worktree may have any directory name.
let repository;
let mode;
let outPath;
function finish(report, code) {
  if (outPath) {
    mkdirSync(resolve(root, outPath, '..'), { recursive: true });
    writeFileSync(resolve(root, outPath), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  }
  process.stdout.write(JSON.stringify(report) + '\n');
  process.exitCode = code;
}
function unavailable(failure) {
  finish({ schema: 'gainos-agent-check/v1', repository, mode, overall: 'incomplete', failure }, 2);
}
const redact = value => String(value ?? '')
  .replace(/(authorization|bearer|token|password|secret|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=<redacted>')
  // Keep ordinary names such as task-artifacts intact, including in syntax errors.
  .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]+/g, 'sk-<redacted>')
  .slice(-2400);
const run = (command, args, options = {}) => {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM';
  return {
    command: [command, ...args].join(' '),
    exitCode: timedOut ? 124 : (typeof result.status === 'number' ? result.status : 1),
    durationMs: Date.now() - started,
    timedOut,
    output: redact(`${result.stderr ?? ''}\n${result.stdout ?? ''}`),
    error: result.error ? redact(result.error.message) : undefined,
  };
};
const git = (...args) => execFileSync('git', args, {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
});
let options;
try {
  options = parseArgs({ options: {
    mode: { type: 'string' }, full: { type: 'boolean' }, json: { type: 'boolean' },
    base: { type: 'string' }, out: { type: 'string' },
  } }).values;
  outPath = options.out;
  mode = options.mode ?? (options.full ? 'full' : 'fast');
  if (!['fast', 'candidate', 'full'].includes(mode) || (options.full && mode !== 'full')) options = undefined;
} catch { options = undefined; }
if (!options) {
  unavailable('invalid-arguments');
} else {
  checkRepository();
}

function checkRepository() {
  try {
    const { name } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    repository = name === 'global-backend' ? 'backend' : name === 'gain-saas' ? 'gain-saas' : undefined;
  } catch { /* unavailable below */ }
  if (!repository) return unavailable('unknown-repository');
  let head, base;
  try {
    head = git('rev-parse', '--verify', 'HEAD').trim();
    base = options.base === undefined ? head
      : git('rev-parse', '--verify', '--end-of-options', `${options.base}^{commit}`).trim();
  } catch { return unavailable('invalid-baseline'); }
  let changed;
  try {
    changed = mode === 'fast' ? new Set([
      ...git('diff', '--name-only', '--no-renames', '-z', base, '--').split('\0'),
      ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0'),
    ].filter(Boolean)) : changedPaths(git, base);
  } catch { return unavailable('changed-paths-unavailable'); }
  runChecks({ changed, base, head });
}

function runChecks({ changed, base, head }) {
  const checks = [];
  const classify = result => {
    if (result.exitCode === 0) return 'passed';
    const output = result.output ?? '';
    if (result.timedOut || (result.error && !result.error.includes('ENOENT'))) return 'tool';
    // A broken project import is a build failure. Only a missing installed tool
    // path establishes the dependency issue in this diagnostic.
    const missingDependency = /Cannot find module ['"][^'"\r\n]*[\\/]node_modules[\\/]/.test(output);
    if (result.error?.includes('ENOENT') || /spawn ENOENT/.test(output) ||
        (missingDependency && !/TS\d+/.test(output))) return 'environment';
    return 'failed';
  };
  const add = (id, result, required = true) => checks.push({ id, required, status: classify(result), ...result });
  add('diff-check', run('git', ['diff', '--check', base, '--']));
  for (const path of [...changed].sort()) {
    if (!/\.[cm]?js$/.test(path) || !lstatSync(resolve(root, path), { throwIfNoEntry: false })?.isFile()) continue;
    add(`syntax:${path}`, run(process.execPath, ['--check', resolve(root, path)]));
  }
  let candidate = { scope: candidateScope([...changed]), status: 'not-checked' };
  if (mode !== 'fast') {
    add('repository', run(process.execPath, ['scripts/check-repository.mjs', base]));
    const docs = candidate.scope === 'documentation';
    if (!docs && !existsSync(resolve(root, 'node_modules'))) {
      checks.push({ id: 'dependencies', required: true, status: 'skipped', reason: 'node_modules is absent; no install is performed by agent-check' });
    } else if (checks.every(check => check.status === 'passed')) {
      const args = ['scripts/candidate-check.mjs', '--base', base];
      if (mode === 'candidate') args.push('--build-only');
      const result = run(process.execPath, args, { timeoutMs: 1_500_000 });
      add(mode === 'full' && !docs ? 'candidate-build-and-journey' : 'candidate-check', result);
      if (result.exitCode === 0) {
        const line = result.output.split('\n').find(row => row.startsWith('CANDIDATE_CHECK='));
        try { candidate = JSON.parse(line.slice('CANDIDATE_CHECK='.length)); } catch { candidate = {}; }
        const expected = candidate?.dirty ? 'draft' : docs ? 'documentation' : mode === 'full' ? 'passed' : 'built';
        if (candidate?.schema !== 'gainos-candidate/v1' || candidate.repository !== repository ||
            candidate.head !== head || candidate.base !== base || candidate.mode !== mode ||
            candidate.scope !== (docs ? 'documentation' : 'runtime') || candidate.status !== expected ||
            Boolean(candidate.journey) !== (mode === 'full' && !docs)) {
          checks.push({ id: 'candidate-receipt', required: true, status: 'failed', reason: 'missing or inconsistent candidate result' });
        }
      }
      // Never run dist-dependent tests after a failed build.
      if (mode === 'full' && !docs && result.exitCode === 0) {
        add('candidate-check-regression', run(process.execPath, ['--test', 'scripts/regression/candidate-check.test.mjs']));
        add('durable-regression', run(process.execPath, [
          '--experimental-strip-types', '--test', 'scripts/regression/mail-evidence.test.mjs', 'scripts/regression/admin-cost.test.mjs',
        ]));
        add('typecheck', run('pnpm', ['typecheck'], { timeoutMs: 300_000 }));
        add('upload-post-sync', run(process.execPath, ['--test', 'scripts/regression/upload-post-sync.test.mjs']));
        add('distribution-integrity', run(process.execPath, [
          '--test',
          'scripts/regression/distribution-editor.test.mjs',
          'scripts/regression/distribution-history.test.mjs',
          'scripts/regression/distribution-execution.test.mjs',
          'scripts/regression/distribution-interactions.test.mjs',
          'scripts/regression/distribution-persistence.test.mjs',
          'scripts/regression/distribution-sync.test.mjs',
        ]));
        add('linkedin-distribution', run(process.execPath, [
          '--test', 'scripts/regression/linkedin-account.test.mjs', 'scripts/regression/linkedin-distribution.test.mjs',
          'scripts/regression/linkedin-execution.test.mjs',
        ]));
        add('admin-roles', run(process.execPath, ['--test', 'scripts/regression/admin-roles.test.mjs']));
        add('admin-cooperation', run(process.execPath, ['--test', 'scripts/regression/admin-cooperation.test.mjs']));
        add('admin-provider-health', run(process.execPath, ['--test', 'scripts/regression/admin-provider-health.test.mjs']));
        add('admin-evaluation', run(process.execPath, ['--test', 'scripts/regression/admin-evaluation.test.mjs']));
        add('admin-customer-storage', run(process.execPath, ['--test', 'scripts/regression/admin-customer-storage.test.mjs']));
        add('admin-resources', run(process.execPath, ['--test', 'scripts/regression/admin-resources.test.mjs']));
        add('admin-workspace-audit', run(process.execPath, ['--test', 'scripts/regression/admin-workspace-audit.test.mjs']));
        add('admin-purge-receipts', run(process.execPath, ['--test', 'scripts/regression/admin-purge-receipts.test.mjs']));
        add('admin-governance', run(process.execPath, ['--test', 'scripts/regression/admin-governance.test.mjs']));
        add('admin-quality', run(process.execPath, ['--test', 'scripts/regression/admin-quality.test.mjs',
          'scripts/regression/admin-quality-engine.test.mjs', 'scripts/regression/admin-quality-outcomes.test.mjs']));
        add('admin-operations', run(process.execPath, ['--test', 'scripts/regression/admin-operations.test.mjs']));
        add('mailbox-privacy', run(process.execPath, [
          '--test', 'scripts/regression/mailbox-purchases.test.mjs', 'scripts/regression/mailbox-avatars.test.mjs',
          'scripts/regression/mailbox-operations.test.mjs',
        ]));
        add('mailbox-dispatch', run(process.execPath, [
          '--test', 'scripts/regression/mailbox-content.test.mjs', 'scripts/regression/mailbox-dispatch.test.mjs',
        ]));
        add('mailbox-ownership', run(process.execPath, [
          '--test', 'scripts/regression/mailbox-ownership.test.mjs', 'scripts/regression/mailbox-oauth.test.mjs',
        ]));
        add('admin-search', run(process.execPath, ['--test', 'scripts/regression/admin-search.test.mjs']));
        add('ops-retirement', run(process.execPath, ['--test', 'scripts/regression/ops-retirement.test.mjs']));
        add('health-recovery', run(process.execPath, ['--test', 'scripts/regression/health-recovery.test.mjs']));
        add('employee-customer-read', run(process.execPath, ['--test', 'scripts/regression/employee-customer-read.test.mjs']));
        add('employee-task-read', run(process.execPath, ['--test', 'scripts/regression/employee-task-read.test.mjs']));
        add('employee-organization', run(process.execPath, ['--test', 'scripts/regression/employee-organization.test.mjs']));
        add('employee-operation-review', run(process.execPath, ['--test', 'scripts/regression/employee-operation-review.test.mjs']));
        add('employee-run-identification', run(process.execPath, ['--test', 'scripts/regression/employee-run-identification.test.mjs']));
        add('employee-pause-boundary', run(process.execPath, ['--test', 'scripts/regression/employee-pause-boundary.test.mjs']));
        add('idempotency-postgres', run(process.execPath, ['--test', 'scripts/regression/idempotency-postgres.test.mjs']));
        add('employee-discovery-authority', run(process.execPath, ['--test', 'scripts/regression/employee-discovery-authority.test.mjs']));
        add('realtime-event-cursor', run(process.execPath, ['--test', 'scripts/regression/realtime-event-cursor.test.mjs']));
        add('supplier-portal-projection', run(process.execPath, ['--test', 'scripts/regression/supplier-portal-projection.test.mjs']));
        add('outreach-jurisdiction-gate', run(process.execPath, ['--test', 'scripts/regression/outreach-jurisdiction-gate.test.mjs']));
        add('step1e-ingest-phone-suppression', run(process.execPath, ['--test', 'scripts/regression/step1e-ingest-phone-suppression.test.mjs']));
        add('step1e-timezone-language', run(process.execPath, ['--test', 'scripts/regression/step1e-timezone-language.test.mjs']));
        add('step2b-web', run(process.execPath, ['--test', 'apps/web-next/scripts/step2b-contract.test.mjs']));
        add('step2b-dispatch', run(process.execPath, ['--test', 'scripts/regression/step2b-dispatch.test.mjs']));
        add('vertical-pack-sourcing', run(process.execPath, ['--test', 'scripts/regression/vertical-pack-sourcing.test.mjs']));
        add('employee-business-sharing', run(process.execPath, [
          '--test', 'scripts/regression/employee-business-sharing.test.mjs', 'scripts/regression/employee-shared-reads.test.mjs',
        ]));
        add('employee-resource-approval', run(process.execPath, ['--test', 'scripts/regression/employee-resource-approval.test.mjs']));
        add('employee-resource-reads', run(process.execPath, [
          '--test', 'scripts/regression/employee-quote-read.test.mjs', 'scripts/regression/employee-resources.test.mjs',
        ]));
        add('purchase-handover', run(process.execPath, [
          '--test', 'scripts/regression/pending-owner.test.mjs', 'scripts/regression/purchase-handover.test.mjs',
        ]));
        add('enterprise-identity', run(process.execPath, [
          '--test', 'scripts/regression/available-admin.test.mjs', 'scripts/regression/employment.test.mjs',
          'scripts/regression/identity-mail.test.mjs',
        ]));
      }
    }
  }
  const failed = checks.some(check => check.status === 'failed' && check.required !== false);
  const incomplete = checks.some(check => check.required && check.status !== 'passed' && check.status !== 'failed');
  const limitations = [
    mode === 'fast' ? 'fast only: diff and JavaScript syntax' : 'single-repository checks only, no paired deployment, independent review or hosted CI',
    ...(candidate?.scope === 'documentation' && mode !== 'fast' ? ['documentation checks only; no application build'] :
      mode === 'candidate' ? ['build evidence only; exercise the changed behaviour separately'] : []),
    ...(candidate?.status === 'draft' ? ['uncommitted changes: rerun after committing'] : []),
    ...checks.filter(check => ['environment', 'tool', 'skipped'].includes(check.status))
      .map(check => `${check.id}: ${check.status}`),
  ];
  const report = {
    schema: 'gainos-agent-check/v1',
    repository,
    mode,
    base,
    head,
    changed: [...changed].sort(),
    verificationLevel: mode,
    candidate,
    overall: failed ? 'failed' : incomplete ? 'incomplete' : 'passed',
    checks,
    limitations,
    generatedAt: new Date().toISOString(),
  };
  finish(report, failed ? 1 : incomplete ? 2 : 0);
}
