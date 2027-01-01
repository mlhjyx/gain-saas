#!/usr/bin/env node
/**
 * Diff-scoped Floor Guard with strict 3-state semantics:
 *   exit 0: clean (no floor violations)
 *   exit 1: one or more floor violations detected
 *   exit 2: invalid invocation, git/baseline error, or malformed structured waiver policy
 *
 * Secret-safe contract: findings report only rule, file, and line/counts — NEVER source line text.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VALID_RULES = new Set([
  'silenced-checker',
  'test-made-easier',
  'test-deleted',
  'assertion-count-decreased',
  'trivial-assertion',
  'unfinished-work',
  'waiver-expired',
]);

const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|py|sh|ya?ml)$/;
const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?|vue)$/;
const PY_SH_YAML_EXT_RE = /\.(?:py|sh|ya?ml)$/;
const TEST_FILE_RE = new RegExp(
  [
    '\\.(?:test|spec)\\.[cm]?[jt]sx?$',
    '_test\\.[cm]?[jt]sx?$',
    '_test\\.go$',
    '(?:^|/)test_[^/]+\\.py$',
    '(?:^|/)(?:__tests__|tests?)/.*\\.(?:[cm]?[jt]sx?|py|go)$',
  ].join('|'),
);

const JS_SUPPRESSION_RE =
  /(?:\/\/|\/\*+)\s*(?:@ts-ignore\b|@ts-nocheck\b|eslint-disable(?:-(?:next-)?line)?\b|oxlint-disable(?:-(?:next-)?line)?\b|biome-ignore\b|istanbul ignore\b|(?:c8|v8) ignore\b|nosemgrep\b|gitleaks:allow\b|Stryker disable\b)/;
const HASH_SUPPRESSION_RE = /#\s*(?:noqa\b|type:\s*ignore\b|nosemgrep\b|gitleaks:allow\b)/;

const SKIP_OR_FOCUS_RE = new RegExp(
  [
    '\\b(?:it|test|describe|context|suite)(?:\\.\\w+)*\\.(?:skip|only|todo)\\b',
    '(?<![.\\w])(?:xit|xdescribe|xtest|fit|fdescribe|fcontext)\\s*\\(',
    '\\b(?:it|test|describe|suite)\\s*\\([^,\\n]+,\\s*\\{[^}\\n]*\\b(?:skip|only|todo)\\s*:\\s*(?:true|[\'"`])',
    '@pytest\\.mark\\.skip\\b',
    '\\bt\\.[Ss]kip\\s*\\(',
  ].join('|'),
);

const ASSERTION_CALL_RE = /\b(?:expect|assert(?:\.\w+)?|should)\s*\(/g;
const TRIVIAL_ASSERTION_RE = new RegExp(
  [
    '\\bassert(?:\\.ok)?\\s*\\(\\s*true\\s*\\)',
    '\\bassert\\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\\s*\\(\\s*(true|false|1|0|\'\'|"")\\s*,\\s*\\1\\s*\\)',
    '\\bexpect\\s*\\(\\s*(true|false|1|0|\'\'|"")\\s*\\)\\.to(?:Be|Equal|StrictEqual)\\s*\\(\\s*\\1\\s*\\)',
  ].join('|'),
);

const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const NOT_IMPL_RE = /\bthrow\s+new\s+\w*Error\s*\(\s*['"`][^'"`]*not\s+implemented/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const DEFAULT_SELF_EXEMPT_PATHS = new Set([
  'scripts/floor-guard.mjs',
  'scripts/regression/floor-guard.test.mjs',
]);

export function isTestFile(relPath) {
  return TEST_FILE_RE.test(relPath);
}

function unquoteGitPath(raw) {
  let s = raw.replace(/\t$/, '');
  if (s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/[0-7]/.test(next) && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
        } else if (next === 't') { bytes.push(0x09); i++; }
        else if (next === 'n') { bytes.push(0x0a); i++; }
        else if (next === 'r') { bytes.push(0x0d); i++; }
        else { bytes.push(next.charCodeAt(0)); i++; }
      } else {
        for (const b of Buffer.from(inner[i], 'utf8')) bytes.push(b);
      }
    }
    s = Buffer.from(bytes).toString('utf8');
  }
  return s.replace(/^[ab]\//, '');
}

export function parseUnifiedDiff(diffText) {
  const added = [];
  const removed = [];
  const deletedFiles = new Set();
  const touchedFiles = new Set();

  let file = '';
  let oldFile = '';
  let inHeader = false;
  let oldLine = 0;
  let newLine = 0;

  for (const line of String(diffText ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      file = '';
      oldFile = '';
      continue;
    }
    if (line.startsWith('@@')) {
      inHeader = false;
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      continue;
    }
    if (inHeader) {
      if (line.startsWith('--- ')) {
        oldFile = unquoteGitPath(line.slice(4));
      } else if (line.startsWith('+++ ')) {
        const newFile = unquoteGitPath(line.slice(4));
        if (newFile === '/dev/null') {
          file = oldFile;
          if (oldFile && oldFile !== '/dev/null') {
            deletedFiles.add(oldFile);
            touchedFiles.add(oldFile);
          }
        } else {
          file = newFile;
          if (file) touchedFiles.add(file);
        }
      }
      continue;
    }
    if (!file || file === '/dev/null') continue;
    if (line.startsWith('+')) {
      added.push({ file, line: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      removed.push({ file, oldPath: oldFile || file, line: oldLine++, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      oldLine++;
      newLine++;
    }
  }

  return { added, removed, deletedFiles, touchedFiles };
}

function isValidIsoDate(value) {
  if (typeof value !== 'string') return false;
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const REQUIRED_WAIVER_KEYS = ['rule', 'path', 'owner', 'reason', 'sunset'];

export function loadStructuredWaivers(policyFilePath) {
  if (!policyFilePath || !existsSync(policyFilePath)) {
    return { ok: true, waivers: [] };
  }
  let st;
  try {
    st = lstatSync(policyFilePath);
  } catch (err) {
    return { ok: false, error: `unreadable waiver policy: ${err.message}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: 'waiver policy must be a regular non-symlink file' };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(policyFilePath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `unreadable or invalid JSON waiver policy: ${err.message}` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'waiver policy must be a JSON object' };
  }
  const topKeys = Object.keys(raw);
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.waivers) || topKeys.some((k) => k !== 'schemaVersion' && k !== 'waivers')) {
    return { ok: false, error: 'waiver policy requires exact top-level keys schemaVersion=1 and waivers array' };
  }
  const waivers = [];
  const seenPairs = new Set();
  for (let i = 0; i < raw.waivers.length; i++) {
    const w = raw.waivers[i];
    if (!w || typeof w !== 'object' || Array.isArray(w)) {
      return { ok: false, error: `waivers[${i}] must be an object` };
    }
    const keys = Object.keys(w);
    if (keys.length !== REQUIRED_WAIVER_KEYS.length || !REQUIRED_WAIVER_KEYS.every((k) => keys.includes(k))) {
      return { ok: false, error: `waivers[${i}] must contain exact keys: ${REQUIRED_WAIVER_KEYS.join(', ')}` };
    }
    const { rule, path, owner, reason, sunset } = w;
    if (!VALID_RULES.has(rule) || rule === 'waiver-expired') {
      return { ok: false, error: `waivers[${i}].rule is invalid` };
    }
    if (typeof path !== 'string' || !path.trim() || path.startsWith('/') || path.includes('..') || path.includes('\\')) {
      return { ok: false, error: `waivers[${i}].path must be a clean relative path` };
    }
    if (typeof owner !== 'string' || !owner.trim() || typeof reason !== 'string' || !reason.trim()) {
      return { ok: false, error: `waivers[${i}] requires non-empty owner and reason` };
    }
    if (!isValidIsoDate(sunset)) {
      return { ok: false, error: `waivers[${i}].sunset must be a valid YYYY-MM-DD date` };
    }
    const pairKey = `${rule}\0${path}`;
    if (seenPairs.has(pairKey)) {
      return { ok: false, error: `waivers[${i}] duplicates existing waiver for ${rule} on ${path}` };
    }
    seenPairs.add(pairKey);
    waivers.push({ rule, path, owner: owner.trim(), reason: reason.trim(), sunset });
  }
  return { ok: true, waivers };
}

function countMatches(text, regex) {
  regex.lastIndex = 0;
  let count = 0;
  while (regex.exec(text) !== null) count++;
  return count;
}

export function analyzeFloorDiff(diffText, options = {}) {
  const waivers = options.waivers ?? [];
  const nowDate = options.nowDate ?? new Date().toISOString().slice(0, 10);
  const selfExemptPaths = options.selfExemptPaths ?? DEFAULT_SELF_EXEMPT_PATHS;
  const vendorPrefixes = options.vendorPrefixes ?? ['packages/vben/'];

  const isVendor = (p) => vendorPrefixes.some((pref) => p.startsWith(pref) && p !== `${pref}VENDOR.md`);
  const activeWaivers = new Set();
  const findings = [];

  for (const w of waivers) {
    if (w.sunset < nowDate) {
      findings.push({ rule: 'waiver-expired', file: w.path, detail: `expired waiver for ${w.rule} (sunset ${w.sunset})` });
    } else {
      activeWaivers.add(`${w.rule}\0${w.path}`);
    }
  }
  const isWaived = (rule, file) => activeWaivers.has(`${rule}\0${file}`);

  const { added, removed, deletedFiles, touchedFiles } = parseUnifiedDiff(diffText);

  const testRemovedAssertions = new Map();
  const testAddedAssertions = new Map();

  for (const entry of added) {
    const { file, line, text } = entry;
    if (isVendor(file)) continue;
    const isSelf = selfExemptPaths.has(file);
    const testFile = isTestFile(file);

    if (testFile) {
      const cnt = countMatches(text, ASSERTION_CALL_RE);
      if (cnt > 0) testAddedAssertions.set(file, (testAddedAssertions.get(file) ?? 0) + cnt);
    }

    if (isSelf) continue;

    if (CODE_EXT_RE.test(file)) {
      const suppressed =
        (JS_TS_EXT_RE.test(file) && JS_SUPPRESSION_RE.test(text)) ||
        (PY_SH_YAML_EXT_RE.test(file) && HASH_SUPPRESSION_RE.test(text));
      if (suppressed && !isWaived('silenced-checker', file)) {
        findings.push({ rule: 'silenced-checker', file, line });
      }
    }

    if (testFile) {
      if (SKIP_OR_FOCUS_RE.test(text) && !isWaived('test-made-easier', file)) {
        findings.push({ rule: 'test-made-easier', file, line });
      }
      if (TRIVIAL_ASSERTION_RE.test(text) && !isWaived('trivial-assertion', file)) {
        findings.push({ rule: 'trivial-assertion', file, line });
      }
    } else if (JS_TS_EXT_RE.test(file) && /^(?:apps|packages|scripts)\//.test(file)) {
      if ((EMPTY_CATCH_RE.test(text) || NOT_IMPL_RE.test(text)) && !isWaived('unfinished-work', file)) {
        findings.push({ rule: 'unfinished-work', file, line });
      }
    }
  }

  for (const file of deletedFiles) {
    if (isVendor(file)) continue;
    if (isTestFile(file) && !isWaived('test-deleted', file)) {
      findings.push({ rule: 'test-deleted', file });
    }
  }

  for (const entry of removed) {
    const { file, text } = entry;
    if (isVendor(file) || deletedFiles.has(file)) continue;
    if (isTestFile(file)) {
      const cnt = countMatches(text, ASSERTION_CALL_RE);
      if (cnt > 0) testRemovedAssertions.set(file, (testRemovedAssertions.get(file) ?? 0) + cnt);
    }
  }

  for (const [file, removedCount] of testRemovedAssertions.entries()) {
    const addedCount = testAddedAssertions.get(file) ?? 0;
    if (addedCount < removedCount && !isWaived('assertion-count-decreased', file)) {
      findings.push({ rule: 'assertion-count-decreased', file, removedCount, addedCount });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    checkedFiles: touchedFiles.size,
  };
}

function runGit(root, args, { allowDiffExit = false } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    if (allowDiffExit && err.status === 1 && typeof err.stdout === 'string') {
      return err.stdout;
    }
    return null;
  }
}

export function runFloorGuard({ root, base, policyPath, nowDate }) {
  if (!root || !base || !/^[0-9a-f]{40}$/.test(base)) {
    return { exitCode: 2, ok: false, error: 'Pass a valid repository root and 40-hex baseline commit SHA', findings: [] };
  }
  const verify = runGit(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]);
  if (!verify) {
    return { exitCode: 2, ok: false, error: `Baseline commit not found in repository: ${base}`, findings: [] };
  }

  const resolvedPolicy = policyPath ? resolve(root, policyPath) : null;
  const waiverRes = loadStructuredWaivers(resolvedPolicy);
  if (!waiverRes.ok) {
    return { exitCode: 2, ok: false, error: waiverRes.error, findings: [] };
  }

  const trackedDiff = runGit(root, ['diff', '--unified=0', '--no-renames', '--no-color', base, '--']);
  if (trackedDiff === null) {
    return { exitCode: 2, ok: false, error: `Failed to compute git diff against ${base}`, findings: [] };
  }

  const untrackedRaw = runGit(root, ['ls-files', '-z', '--others', '--exclude-standard']);
  if (untrackedRaw === null) {
    return { exitCode: 2, ok: false, error: 'Failed to enumerate untracked files', findings: [] };
  }

  const chunks = [trackedDiff];
  for (const rel of untrackedRaw.split('\0').filter(Boolean)) {
    const abs = resolve(root, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) continue;
    const d = runGit(root, ['diff', '--no-index', '--unified=0', '--no-color', '--', '/dev/null', rel], { allowDiffExit: true });
    if (d === null) {
      return { exitCode: 2, ok: false, error: `Failed to diff untracked file: ${rel}`, findings: [] };
    }
    chunks.push(d);
  }

  const result = analyzeFloorDiff(chunks.join('\n'), { waivers: waiverRes.waivers, nowDate });
  return {
    exitCode: result.ok ? 0 : 1,
    ok: result.ok,
    base,
    checkedFiles: result.checkedFiles,
    findings: result.findings,
  };
}

export function formatFinding(f) {
  if (typeof f.line === 'number') return `[${f.rule}] ${f.file}:${f.line}`;
  if (typeof f.removedCount === 'number') {
    return `[${f.rule}] ${f.file} (assertions removed=${f.removedCount}, added=${f.addedCount})`;
  }
  if (f.detail) return `[${f.rule}] ${f.file}: ${f.detail}`;
  return `[${f.rule}] ${f.file}`;
}

function main() {
  const args = process.argv.slice(2);
  let base = null;
  let policyPath = null;
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') asJson = true;
    else if (a === '--base' && i + 1 < args.length) base = args[++i];
    else if (a === '--policy' && i + 1 < args.length) policyPath = args[++i];
    else if (!a.startsWith('-') && !base) base = a;
    else {
      console.error('floor-guard: usage: node scripts/floor-guard.mjs <40-hex-base-sha> [--policy <path>] [--json]');
      process.exit(2);
    }
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  const res = runFloorGuard({ root, base, policyPath });
  if (asJson) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (res.exitCode === 2) {
    console.error(`floor-guard: ERROR: ${res.error}`);
  } else if (res.exitCode === 1) {
    console.error(`floor-guard: ${res.findings.length} floor violation(s):`);
    for (const f of res.findings) console.error(`  ${formatFinding(f)}`);
  } else {
    console.log(`floor-guard: clean (${res.checkedFiles} touched file(s))`);
  }
  process.exit(res.exitCode);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
