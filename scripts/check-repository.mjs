import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatFinding, runFloorGuard } from './floor-guard.mjs';
import { scanPnpmLicenses } from './spdx-license-check.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const paths = new Set(git('ls-files', '-z', '--cached', '--others', '--exclude-standard'));
const base = process.argv[2];
if (!base || !/^[0-9a-f]{40}$/.test(base)) {
  console.error('Pass the full baseline commit ID');
  process.exit(2);
}
try {
  execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
} catch {
  console.error(`Baseline commit not found in repository: ${base}`);
  process.exit(2);
}
const changed = [
  ...git('diff', '--name-only', '--no-renames', '-z', base, '--'),
  ...git('ls-files', '-z', '--others', '--exclude-standard'),
];
let links = 0;
function fail(path, message) {
  console.error(path + ': ' + message);
  if (process.exitCode !== 2) process.exitCode = 1;
}
for (const path of paths) {
  if (path.startsWith('packages/vben/') && path !== 'packages/vben/VENDOR.md') continue;
  if (/^(?:\.codex\/hooks\.json|\.agents\/hooks\.json|scripts\/agent-(?:stop-hook|check)\.mjs|scripts\/candidate-check\.mjs)$/.test(path) &&
      existsSync(resolve(root, path))) {
    const content = readFileSync(resolve(root, path), 'utf8');
    if (/(?:\/home\/[A-Za-z0-9._-]+\/|\/Users\/[A-Za-z0-9._-]+\/|\/root\/|\$HOME\/\.fnm\/node-versions\/)/.test(content)) {
      fail(path, 'hook or check script must not hardcode a personal home directory or pinned $HOME/.fnm runtime path');
    }
  }
  if (/(?:^|\/)package\.json$/.test(path) && existsSync(resolve(root, path))) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(root, path), 'utf8'));
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
      for (const banned of ['country-state-city', 'date-holidays', 'pdf-parse', 'world-countries']) {
        if (banned in allDeps) {
          fail(path, `disallowed copyleft/ODbL/share-alike/unmaintained dependency: ${banned}`);
        }
      }
    } catch { /* ignore malformed non-json */ }
  }
  if (/^\.github\/workflows\/.*\.ya?ml$/.test(path)) {
    const yaml = readFileSync(resolve(root, path), 'utf8');
    for (const [, ref] of yaml.matchAll(/^\s*(?:-\s*)?uses:\s*['"]?([^'"\s#]+)/gm)) {
      if (!ref.startsWith('./') && !/@(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/i.test(ref)) {
        fail(path, 'external action is not pinned: ' + ref);
      }
    }
  }
  if (!path.endsWith('.md') || !existsSync(resolve(root, path))) continue;
  const body = readFileSync(resolve(root, path), 'utf8').replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
  for (const [, href] of body.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:\w+:|#|\/)/.test(href)) continue;
    const ref = decodeURIComponent(href.split(/[?#]/)[0]);
    if (!ref) continue;
    const target = resolve(root, dirname(path), ref);
    const rel = target.slice(root.length);
    if (!target.startsWith(root) || !existsSync(target) ||
        (!paths.has(rel) && ![...paths].some(p => p.startsWith(rel + '/')))) {
      fail(path, 'missing tracked reference ' + ref);
    }
    links++;
  }
}
for (const path of changed.filter(p => paths.has(p) && existsSync(resolve(root, p)))) {
  // Reviewed regression files. The local candidate journey runs only on explicit full checks.
  if (path === 'scripts/regression/candidate-check.test.mjs' ||
      path === 'scripts/regression/candidate-e2e.test.mjs' ||
      path === 'scripts/regression/upload-post-sync.test.mjs' ||
      path === 'scripts/regression/distribution-editor.test.mjs' ||
      path === 'scripts/regression/distribution-history.test.mjs' ||
      path === 'scripts/regression/distribution-execution.test.mjs' ||
      path === 'scripts/regression/distribution-interactions.test.mjs' ||
      path === 'scripts/regression/distribution-persistence.test.mjs' ||
      path === 'scripts/regression/distribution-sync.test.mjs' ||
      path === 'scripts/regression/ops-retirement.test.mjs' ||
      path === 'scripts/regression/mail-evidence.test.mjs' || path === 'scripts/regression/admin-cost.test.mjs' ||
      path === 'scripts/regression/admin-roles.test.mjs' ||
      path === 'scripts/regression/admin-cooperation.test.mjs' ||
      path === 'scripts/regression/admin-provider-health.test.mjs' ||
      path === 'scripts/regression/admin-evaluation.test.mjs' ||
      path === 'scripts/regression/admin-customer-storage.test.mjs' ||
      path === 'scripts/regression/admin-resources.test.mjs' ||
      path === 'scripts/regression/admin-workspace-audit.test.mjs' ||
      path === 'scripts/regression/admin-purge-receipts.test.mjs' ||
      path === 'scripts/regression/admin-governance.test.mjs' ||
      path === 'scripts/regression/admin-quality.test.mjs' ||
      path === 'scripts/regression/admin-quality-engine.test.mjs' ||
      path === 'scripts/regression/admin-quality-outcomes.test.mjs' ||
      path === 'scripts/regression/admin-quality-fixture.mjs' ||
      path === 'scripts/regression/admin-operations.test.mjs' ||
      path === 'scripts/regression/mailbox-ownership.test.mjs' || path === 'scripts/regression/mailbox-oauth.test.mjs' ||
      path === 'scripts/regression/mailbox-content.test.mjs' || path === 'scripts/regression/mailbox-dispatch.test.mjs' ||
      path === 'scripts/regression/mailbox-purchases.test.mjs' || path === 'scripts/regression/mailbox-avatars.test.mjs' ||
      path === 'scripts/regression/mailbox-operations.test.mjs' ||
      path === 'scripts/regression/admin-search.test.mjs' || path === 'scripts/regression/available-admin.test.mjs' ||
      path === 'scripts/regression/health-recovery.test.mjs' ||
      path === 'scripts/regression/employment.test.mjs' || path === 'scripts/regression/identity-mail.test.mjs' || path === 'scripts/regression/pending-owner.test.mjs' ||
      path === 'scripts/regression/idempotency-postgres.test.mjs' ||
      path === 'scripts/regression/purchase-handover.test.mjs' || path === 'scripts/regression/linkedin-account.test.mjs' ||
      path === 'scripts/regression/linkedin-distribution.test.mjs' || path === 'scripts/regression/linkedin-execution.test.mjs' ||
      path === 'scripts/regression/employee-customer-read.test.mjs' || path === 'scripts/regression/employee-task-read.test.mjs' ||
      path === 'scripts/regression/employee-organization.test.mjs' ||
      path === 'scripts/regression/employee-operation-review.test.mjs' ||
      path === 'scripts/regression/employee-run-identification.test.mjs' ||
      path === 'scripts/regression/employee-pause-boundary.test.mjs' ||
      path === 'scripts/regression/employee-discovery-authority.test.mjs' ||
      path === 'scripts/regression/realtime-event-cursor.test.mjs' ||
      path === 'scripts/regression/supplier-portal-projection.test.mjs' ||
      path === 'scripts/regression/outreach-jurisdiction-gate.test.mjs' ||
      path === 'scripts/regression/step1e-ingest-phone-suppression.test.mjs' ||
      path === 'scripts/regression/step1e-timezone-language.test.mjs' ||
      path === 'scripts/regression/step2b-dispatch.test.mjs' || path === 'apps/web-next/scripts/step2b-contract.test.mjs' ||
      path === 'scripts/regression/vertical-pack-sourcing.test.mjs' ||
      path === 'scripts/regression/employee-business-sharing.test.mjs' ||
      path === 'scripts/regression/employee-shared-reads.test.mjs' ||
      path === 'scripts/regression/employee-resource-approval.test.mjs' ||
      path === 'scripts/regression/employee-quote-read.test.mjs' ||
      path === 'scripts/regression/employee-resources.test.mjs' ||
      path === 'scripts/regression/floor-guard.test.mjs') continue;
  if (/(?:^|\/)(?:__tests__|tests?)\/.*\.(?:[cm]?[jt]sx?|py|go)$|\.(?:spec|test)\.[cm]?[jt]sx?$|_test\.go$/.test(path)) {
    fail(path, 'place regression probes in the task evidence directory');
  }
}
// Layer-1 npm/pnpm SPDX metadata scan (direct + installed transitive packages;
// checks both singular `license` and plural `licenses` array).
// Layers 2-3 (embedded datasets & model weights) remain governed by review rule & Step 1-2 follow-up.
const PNPM_LICENSE_WAIVERS = {
  'commitlint-plugin-function-rules@5.0.1': {
    license: 'GPL-3.0-or-later',
    devOnly: true,
    allowedPackageJsons: ['packages/vben/internal/lint-configs/commitlint-config/package.json'],
    scope: 'dev-only vben internal lint-config package; forbidden in apps/* or runtime packages',
  },
};
const workspacePkgJsons = [...paths].filter(p => /(?:^|\/)package\.json$/.test(p));
for (const v of scanPnpmLicenses(root, PNPM_LICENSE_WAIVERS, workspacePkgJsons)) {
  fail(v.reason ? v.path : 'pnpm-lock.yaml', v.reason || `disallowed SPDX license in installed dependency ${v.id}: ${v.license}`);
}
// Orphan regression test guard: every scripts/regression/*.test.mjs must be executed by CI
// unless explicitly documented as a local-only candidate journey.
const LOCAL_ONLY_REGRESSION_TESTS = new Set(['scripts/regression/candidate-e2e.test.mjs']);
const ciWorkflowPath = resolve(root, '.github/workflows/ci.yml');
if (existsSync(ciWorkflowPath)) {
  const activeCiLines = readFileSync(ciWorkflowPath, 'utf8')
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n');
  for (const path of paths) {
    if (!/^scripts\/regression\/[^/]+\.test\.mjs$/.test(path)) continue;
    if (LOCAL_ONLY_REGRESSION_TESTS.has(path)) continue;
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(?:^|[\\s'"])${escaped}(?:$|[\\s'"])`).test(activeCiLines)) {
      fail(path, 'orphan regression test is not executed in .github/workflows/ci.yml');
    }
  }
}
console.log('Verified relative links:', links);
if (changed.some(p => p.startsWith('packages/vben/') && p !== 'packages/vben/VENDOR.md') &&
    !changed.includes('packages/vben/VENDOR.md')) {
  fail('packages/vben/VENDOR.md', 'record the upstream change and its purpose');
}
for (const file of changed.filter(p => paths.has(p) && /^docs\/.*\.md$/.test(p))) {
  if (!/^docs\/(?:[a-z0-9-]+\/)*(?:README|[a-z0-9-]+)\.md$/.test(file)) fail(file, 'use lowercase hyphenated paths');
}
// Diff-scoped Floor Guard (3-state: 0 clean, 1 violation, 2 invalid/incomplete check).
const defaultPolicyRel = 'docs/engineering/floor-guard-waivers.json';
let defaultPolicyExists = false;
try {
  lstatSync(resolve(root, defaultPolicyRel));
  defaultPolicyExists = true;
} catch {
  defaultPolicyExists = false;
}
const floorRes = runFloorGuard({
  root,
  base,
  policyPath: defaultPolicyExists ? defaultPolicyRel : null,
  policyRequired: defaultPolicyExists,
});
if (floorRes.exitCode === 2) {
  console.error('floor-guard: ' + floorRes.error);
  process.exitCode = 2;
} else if (floorRes.exitCode === 1) {
  for (const f of floorRes.findings) fail(f.file, formatFinding(f));
}
