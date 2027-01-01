#!/usr/bin/env node
/**
 * Diff-scoped Floor Guard with strict 3-state semantics:
 *   exit 0: clean (no floor violations)
 *   exit 1: one or more floor violations detected
 *   exit 2: invalid invocation, git/baseline error, or malformed/missing structured waiver policy
 *
 * Secret-safe contract: findings and parse errors NEVER echo source lines or raw waiver input text.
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
    '\\b(?:it|test|describe|suite)\\s*\\([^,]{1,200},\\s*\\{[^}]{0,300}\\b(?:skip|only|todo)\\s*:\\s*(?:true|[\'"`])',
    '@pytest\\.mark\\.skip\\b',
    '\\bt\\.[Ss]kip\\s*\\(',
  ].join('|'),
  'g',
);

const ASSERTION_CALL_RE = /\b(?:expect|assert(?:\.\w+)?|should)\s*\(/g;
const TRIVIAL_ASSERTION_RE = new RegExp(
  [
    '\\bassert(?:\\.ok)?\\s*\\(\\s*true\\s*\\)',
    '\\bassert\\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\\s*\\(\\s*(true|false|1|0|\'\'|"")\\s*,\\s*\\1\\s*\\)',
    '\\bexpect\\s*\\(\\s*(true|false|1|0|\'\'|"")\\s*\\)\\.to(?:Be|Equal|StrictEqual)\\s*\\(\\s*\\1\\s*\\)',
  ].join('|'),
  'g',
);

const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
const NOT_IMPL_RE = /\bthrow\s+new\s+\w*Error\s*\(\s*['"`][^'"`]*not\s+implemented/gi;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BAD_WAIVER_PATH_RE = /[*?[\]{}\x00-\x1f\x7f]/;

const DEFAULT_SELF_EXEMPT_PATHS = new Set([
  'scripts/floor-guard.mjs',
  'scripts/regression/floor-guard.test.mjs',
]);

export function isTestFile(relPath) {
  return TEST_FILE_RE.test(relPath);
}

/**
 * Strip JS/TS/Go comments (//... and /*...*\/) while preserving string literals and exact newline count.
 * For Python files, also strips # comments outside quotes.
 */
function stripCommentsPreserveLines(text, { hashComments = false } = {}) {
  let out = '';
  let i = 0;
  const n = text.length;
  let quote = null;
  while (i < n) {
    const ch = text[i];
    const next = i + 1 < n ? text[i + 1] : '';
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (!hashComments && ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < n && text[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (!hashComments && ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n) {
        if (text[i] === '*' && i + 1 < n && text[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (hashComments && ch === '#') {
      out += ' ';
      i++;
      while (i < n && text[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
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

function buildContiguousHunks(entries) {
  const hunks = [];
  let cur = null;
  for (const e of entries) {
    if (cur && cur.file === e.file && e.line === cur.lines[cur.lines.length - 1] + 1) {
      cur.lines.push(e.line);
      cur.texts.push(e.text);
    } else {
      cur = { file: e.file, lines: [e.line], texts: [e.text] };
      hunks.push(cur);
    }
  }
  return hunks.map((h) => {
    const rawText = h.texts.join('\n');
    const codeText = stripCommentsPreserveLines(rawText, { hashComments: h.file.endsWith('.py') });
    return { file: h.file, lines: h.lines, rawText, codeText };
  });
}

function lineAtOffset(hunk, index) {
  let nl = 0;
  for (let i = 0; i < index && i < hunk.rawText.length; i++) {
    if (hunk.rawText.charCodeAt(i) === 10) nl++;
  }
  return hunk.lines[Math.min(nl, hunk.lines.length - 1)];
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

const REQUIRED_WAIVER_KEYS = ['rule', 'path', 'owner', 'reason', 'expires'];

export function loadStructuredWaivers(policyFilePath, { required = false } = {}) {
  if (!policyFilePath) {
    return required ? { ok: false, error: 'waiver policy path is required' } : { ok: true, waivers: [] };
  }
  let st;
  try {
    st = lstatSync(policyFilePath);
  } catch (err) {
    if (err && err.code === 'ENOENT' && !required) {
      return { ok: true, waivers: [] };
    }
    return { ok: false, error: err && err.code === 'ENOENT' ? 'waiver policy file not found' : 'unreadable waiver policy file' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, error: 'waiver policy must be a regular non-symlink file' };
  }
  let rawBytes;
  try {
    rawBytes = readFileSync(policyFilePath);
  } catch {
    return { ok: false, error: 'unreadable waiver policy file' };
  }
  let rawText;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    return { ok: false, error: 'invalid UTF-8 encoding in waiver policy file' };
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch {
    // Secret-safe: never forward JSON.parse err.message (which echoes raw unquoted tokens).
    return { ok: false, error: 'invalid JSON syntax in waiver policy file' };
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
    const { rule, path, owner, reason, expires } = w;
    if (!VALID_RULES.has(rule) || rule === 'waiver-expired') {
      return { ok: false, error: `waivers[${i}].rule is invalid` };
    }
    if (
      typeof path !== 'string' ||
      !path.trim() ||
      path !== path.trim() ||
      path.startsWith('/') ||
      path.startsWith('./') ||
      path.endsWith('/') ||
      path.includes('..') ||
      path.includes('\\') ||
      path.includes('//') ||
      BAD_WAIVER_PATH_RE.test(path)
    ) {
      return { ok: false, error: `waivers[${i}].path must be an exact clean relative file path without wildcards` };
    }
    if (typeof owner !== 'string' || !owner.trim() || typeof reason !== 'string' || !reason.trim()) {
      return { ok: false, error: `waivers[${i}] requires non-empty owner and reason` };
    }
    if (!isValidIsoDate(expires)) {
      return { ok: false, error: `waivers[${i}].expires must be a valid YYYY-MM-DD date` };
    }
    const pairKey = `${rule}\0${path}`;
    if (seenPairs.has(pairKey)) {
      return { ok: false, error: `waivers[${i}] duplicates existing waiver for ${rule} on ${path}` };
    }
    seenPairs.add(pairKey);
    waivers.push({ rule, path, owner: owner.trim(), reason: reason.trim(), expires });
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
  const seenFinding = new Set();

  function addFinding(f) {
    const k = `${f.rule}\0${f.file}\0${f.line ?? ''}\0${f.detail ?? ''}`;
    if (!seenFinding.has(k)) {
      seenFinding.add(k);
      findings.push(f);
    }
  }

  for (const w of waivers) {
    if (w.expires < nowDate) {
      addFinding({ rule: 'waiver-expired', file: w.path, detail: `expired waiver for ${w.rule} (expires ${w.expires})` });
    } else {
      activeWaivers.add(`${w.rule}\0${w.path}`);
    }
  }
  const isWaived = (rule, file) => activeWaivers.has(`${rule}\0${file}`);

  const { added, removed, deletedFiles, touchedFiles } = parseUnifiedDiff(diffText);

  // 1. Line-level checker suppression scan (suppression directives live inside comments).
  for (const entry of added) {
    const { file, line, text } = entry;
    if (isVendor(file) || selfExemptPaths.has(file)) continue;
    if (CODE_EXT_RE.test(file)) {
      const suppressed =
        (JS_TS_EXT_RE.test(file) && JS_SUPPRESSION_RE.test(text)) ||
        (PY_SH_YAML_EXT_RE.test(file) && HASH_SUPPRESSION_RE.test(text));
      if (suppressed && !isWaived('silenced-checker', file)) {
        addFinding({ rule: 'silenced-checker', file, line });
      }
    }
  }

  // 2. Contiguous hunk scan for multiline constructs & comment-stripped assertion counting.
  const addedHunks = buildContiguousHunks(added);
  const removedHunks = buildContiguousHunks(removed);
  const testAddedAssertions = new Map();
  const testRemovedAssertions = new Map();

  for (const hunk of addedHunks) {
    const { file, rawText, codeText } = hunk;
    if (isVendor(file)) continue;
    const isSelf = selfExemptPaths.has(file);
    const testFile = isTestFile(file);

    if (testFile) {
      const cnt = countMatches(codeText, ASSERTION_CALL_RE);
      if (cnt > 0) testAddedAssertions.set(file, (testAddedAssertions.get(file) ?? 0) + cnt);
    }

    if (isSelf) continue;

    if (testFile) {
      SKIP_OR_FOCUS_RE.lastIndex = 0;
      let m;
      while ((m = SKIP_OR_FOCUS_RE.exec(codeText)) !== null) {
        if (!isWaived('test-made-easier', file)) {
          addFinding({ rule: 'test-made-easier', file, line: lineAtOffset(hunk, m.index) });
        }
      }
      TRIVIAL_ASSERTION_RE.lastIndex = 0;
      while ((m = TRIVIAL_ASSERTION_RE.exec(codeText)) !== null) {
        if (!isWaived('trivial-assertion', file)) {
          addFinding({ rule: 'trivial-assertion', file, line: lineAtOffset(hunk, m.index) });
        }
      }
    } else if (JS_TS_EXT_RE.test(file) && /^(?:apps|packages|scripts)\//.test(file)) {
      // Empty catch runs on rawText so commented catches (`catch { /* reason */ }`) stay allowed,
      // while single-line AND multiline empty catches (`catch (e) {\n  \n}`) are caught.
      EMPTY_CATCH_RE.lastIndex = 0;
      let m;
      while ((m = EMPTY_CATCH_RE.exec(rawText)) !== null) {
        if (!isWaived('unfinished-work', file)) {
          addFinding({ rule: 'unfinished-work', file, line: lineAtOffset(hunk, m.index) });
        }
      }
      NOT_IMPL_RE.lastIndex = 0;
      while ((m = NOT_IMPL_RE.exec(codeText)) !== null) {
        if (!isWaived('unfinished-work', file)) {
          addFinding({ rule: 'unfinished-work', file, line: lineAtOffset(hunk, m.index) });
        }
      }
    }
  }

  for (const file of deletedFiles) {
    if (isVendor(file)) continue;
    if (isTestFile(file) && !isWaived('test-deleted', file)) {
      addFinding({ rule: 'test-deleted', file });
    }
  }

  for (const hunk of removedHunks) {
    const { file, codeText } = hunk;
    if (isVendor(file) || deletedFiles.has(file)) continue;
    if (isTestFile(file)) {
      const cnt = countMatches(codeText, ASSERTION_CALL_RE);
      if (cnt > 0) testRemovedAssertions.set(file, (testRemovedAssertions.get(file) ?? 0) + cnt);
    }
  }

  for (const [file, removedCount] of testRemovedAssertions.entries()) {
    const addedCount = testAddedAssertions.get(file) ?? 0;
    if (addedCount < removedCount && !isWaived('assertion-count-decreased', file)) {
      addFinding({ rule: 'assertion-count-decreased', file, removedCount, addedCount });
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

export function runFloorGuard({ root, base, policyPath, policyRequired = false, nowDate }) {
  if (!root || !base || !/^[0-9a-f]{40}$/.test(base)) {
    return { exitCode: 2, ok: false, error: 'Pass a valid repository root and 40-hex baseline commit SHA', findings: [] };
  }
  const verify = runGit(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]);
  if (!verify) {
    return { exitCode: 2, ok: false, error: `Baseline commit not found in repository: ${base}`, findings: [] };
  }

  const resolvedPolicy = policyPath ? resolve(root, policyPath) : null;
  const waiverRes = loadStructuredWaivers(resolvedPolicy, { required: Boolean(policyRequired) });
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
  let policyExplicit = false;
  let asJson = false;

  const usageExit2 = (msg) => {
    console.error(`floor-guard: ERROR: ${msg}`);
    process.exit(2);
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') {
      asJson = true;
    } else if (a === '--base') {
      if (base !== null) usageExit2('duplicate --base argument');
      const val = args[++i];
      if (!val || val.startsWith('-')) usageExit2('--base requires a 40-hex commit SHA value');
      base = val;
    } else if (a === '--policy') {
      if (policyExplicit) usageExit2('duplicate --policy argument');
      const val = args[++i];
      if (!val || val.startsWith('-')) usageExit2('--policy requires a file path value');
      policyPath = val;
      policyExplicit = true;
    } else if (!a.startsWith('-') && base === null) {
      base = a;
    } else {
      usageExit2('usage: node scripts/floor-guard.mjs <40-hex-base-sha> [--policy <path>] [--json]');
    }
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  const res = runFloorGuard({ root, base, policyPath, policyRequired: policyExplicit });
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
