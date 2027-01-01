#!/usr/bin/env node
/**
 * Diff-scoped Floor Guard with strict 3-state semantics:
 *   exit 0: clean (no floor violations)
 *   exit 1: one or more floor violations detected
 *   exit 2: invalid invocation, git/baseline error, or malformed/missing structured waiver policy
 *
 * Whole-file before-vs-after net-delta analysis on touched files closes partial-edit blind spots
 * (wrapping existing assertions in block comments, emptying existing catch bodies, inserting
 * `skip: true` into existing multi-line test options) without false-positiving on legacy code.
 *
 * Secret-safe contract: findings and parse errors NEVER echo source lines or raw waiver input text.
 */
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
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

// Comma-safe quoted string literal so test names like `test('owner, employee...', { skip: true })` match.
const QUOTED_STR =
  `(?:'(?:\\\\.|[^'\\\\\\n]){0,300}'|"(?:\\\\.|[^"\\\\\\n]){0,300}"|\`(?:\\\\.|[^\`\\\\]){0,300}\`)`;
const SKIP_OR_FOCUS_RE = new RegExp(
  [
    '\\b(?:it|test|describe|context|suite)(?:\\.\\w+)*\\.(?:skip|only|todo)\\b',
    '(?<![.\\w])(?:xit|xdescribe|xtest|fit|fdescribe|fcontext)\\s*\\(',
    `\\b(?:it|test|describe|suite)\\s*\\(\\s*(?:(?:${QUOTED_STR}|[^,(\\n]{1,120})\\s*,\\s*)?\\{[^}]{0,400}\\b(?:skip|only|todo)\\s*:\\s*(?:true|['"\`])`,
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
 * Single/double quotes reset on unescaped newlines so quotes inside regex literals cannot swallow code.
 * For Python files, strips # comments outside quotes.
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
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = null;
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

function isIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Single-pass lexical empty-catch detector (1-based line numbers).
 * Skips comments and string literals outside catch bodies, while treating comments INSIDE `{ ... }`
 * as non-empty (so `catch (e) { /* reason *\/ }` and multiline commented catches remain allowed).
 */
function findEmptyCatchLines(text) {
  const lines = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let quote = null;

  const advance = (ch) => {
    if (ch === '\n') line++;
    i++;
  };

  while (i < n) {
    const ch = text[i];
    const next = i + 1 < n ? text[i + 1] : '';
    if (quote) {
      if (ch === '\\' && i + 1 < n) {
        advance(ch);
        advance(text[i]);
        continue;
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = null;
      advance(ch);
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      advance(ch);
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n) {
        if (text[i] === '*' && i + 1 < n && text[i + 1] === '/') {
          i += 2;
          break;
        }
        advance(text[i]);
      }
      continue;
    }
    if (
      ch === 'c' &&
      text.startsWith('catch', i) &&
      !isIdentChar(i > 0 ? text[i - 1] : '') &&
      !isIdentChar(i + 5 < n ? text[i + 5] : '')
    ) {
      const catchLine = line;
      let j = i + 5;
      while (j < n && /\s/.test(text[j])) j++;
      if (j < n && text[j] === '(') {
        let depth = 0;
        let q2 = null;
        while (j < n) {
          const c2 = text[j];
          if (q2) {
            if (c2 === '\\' && j + 1 < n) { j += 2; continue; }
            if (c2 === q2 || (c2 === '\n' && q2 !== '`')) q2 = null;
            j++;
            continue;
          }
          if (c2 === '\'' || c2 === '"' || c2 === '`') { q2 = c2; j++; continue; }
          if (c2 === '(') depth++;
          else if (c2 === ')') {
            depth--;
            if (depth === 0) { j++; break; }
          }
          j++;
        }
        while (j < n && /\s/.test(text[j])) j++;
      }
      if (j < n && text[j] === '{') {
        let k = j + 1;
        while (k < n && /\s/.test(text[k])) k++;
        if (k < n && text[k] === '}') {
          lines.push(catchLine);
        }
      }
      i += 5;
      continue;
    }
    advance(ch);
  }
  return lines;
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

function matchLineNumbers(text, regex) {
  const lines = [];
  regex.lastIndex = 0;
  let m;
  while ((m = regex.exec(text)) !== null) {
    let ln = 1;
    for (let i = 0; i < m.index; i++) {
      if (text.charCodeAt(i) === 10) ln++;
    }
    lines.push(ln);
    if (m.index === regex.lastIndex) regex.lastIndex++;
  }
  return lines;
}

function pickIntroducedLines(beforeLines, afterLines, touchedLineSet) {
  const delta = afterLines.length - beforeLines.length;
  if (delta <= 0) return [];
  const beforeCounts = new Map();
  for (const ln of beforeLines) beforeCounts.set(ln, (beforeCounts.get(ln) ?? 0) + 1);

  const prioritized = [];
  const fallback = [];
  for (const ln of afterLines) {
    const nearTouched = touchedLineSet && (
      touchedLineSet.has(ln) ||
      touchedLineSet.has(ln - 1) ||
      touchedLineSet.has(ln + 1) ||
      touchedLineSet.has(ln + 2)
    );
    const rem = beforeCounts.get(ln) ?? 0;
    if (nearTouched) {
      prioritized.push(ln);
    } else if (rem > 0) {
      beforeCounts.set(ln, rem - 1);
      fallback.push(ln);
    } else {
      prioritized.push(ln);
    }
  }
  return [...prioritized, ...fallback].slice(0, delta);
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
  const fileSnapshots = options.fileSnapshots instanceof Map ? options.fileSnapshots : null;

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

  const touchedLineMap = new Map();
  for (const e of added) {
    if (!touchedLineMap.has(e.file)) touchedLineMap.set(e.file, new Set());
    touchedLineMap.get(e.file).add(e.line);
  }
  for (const e of removed) {
    if (!touchedLineMap.has(e.file)) touchedLineMap.set(e.file, new Set());
    touchedLineMap.get(e.file).add(e.line);
  }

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

  // 2. Deleted test files.
  for (const file of deletedFiles) {
    if (isVendor(file)) continue;
    if (isTestFile(file) && !isWaived('test-deleted', file)) {
      addFinding({ rule: 'test-deleted', file });
    }
  }

  // 3. Whole-file net-delta scan for files with before/after snapshots (eliminates partial-edit blind spots).
  const snapshotHandled = new Set();
  if (fileSnapshots) {
    for (const file of touchedFiles) {
      if (deletedFiles.has(file) || isVendor(file) || selfExemptPaths.has(file)) continue;
      const snap = fileSnapshots.get(file);
      if (!snap) continue;
      snapshotHandled.add(file);

      const hashComments = file.endsWith('.py');
      const beforeCode = stripCommentsPreserveLines(snap.beforeText, { hashComments });
      const afterCode = stripCommentsPreserveLines(snap.afterText, { hashComments });
      const touchedSet = touchedLineMap.get(file);

      if (isTestFile(file)) {
        const beforeAsserts = countMatches(beforeCode, ASSERTION_CALL_RE);
        const afterAsserts = countMatches(afterCode, ASSERTION_CALL_RE);
        if (afterAsserts < beforeAsserts && !isWaived('assertion-count-decreased', file)) {
          addFinding({
            rule: 'assertion-count-decreased',
            file,
            removedCount: beforeAsserts - afterAsserts,
            addedCount: 0,
          });
        }
        const beforeSkips = matchLineNumbers(beforeCode, SKIP_OR_FOCUS_RE);
        const afterSkips = matchLineNumbers(afterCode, SKIP_OR_FOCUS_RE);
        for (const ln of pickIntroducedLines(beforeSkips, afterSkips, touchedSet)) {
          if (!isWaived('test-made-easier', file)) {
            addFinding({ rule: 'test-made-easier', file, line: ln });
          }
        }
        const beforeTrivial = matchLineNumbers(beforeCode, TRIVIAL_ASSERTION_RE);
        const afterTrivial = matchLineNumbers(afterCode, TRIVIAL_ASSERTION_RE);
        for (const ln of pickIntroducedLines(beforeTrivial, afterTrivial, touchedSet)) {
          if (!isWaived('trivial-assertion', file)) {
            addFinding({ rule: 'trivial-assertion', file, line: ln });
          }
        }
      } else if (JS_TS_EXT_RE.test(file) && /^(?:apps|packages|scripts)\//.test(file)) {
        const beforeEmpty = findEmptyCatchLines(snap.beforeText);
        const afterEmpty = findEmptyCatchLines(snap.afterText);
        for (const ln of pickIntroducedLines(beforeEmpty, afterEmpty, touchedSet)) {
          if (!isWaived('unfinished-work', file)) {
            addFinding({ rule: 'unfinished-work', file, line: ln });
          }
        }
        const beforeNotImpl = matchLineNumbers(beforeCode, NOT_IMPL_RE);
        const afterNotImpl = matchLineNumbers(afterCode, NOT_IMPL_RE);
        for (const ln of pickIntroducedLines(beforeNotImpl, afterNotImpl, touchedSet)) {
          if (!isWaived('unfinished-work', file)) {
            addFinding({ rule: 'unfinished-work', file, line: ln });
          }
        }
      }
    }
  }

  // 4. Hunk-level fallback for pure diff-text invocations without fileSnapshots.
  const addedHunks = buildContiguousHunks(added);
  const removedHunks = buildContiguousHunks(removed);
  const testAddedAssertions = new Map();
  const testRemovedAssertions = new Map();

  for (const hunk of addedHunks) {
    const { file, rawText, codeText } = hunk;
    if (snapshotHandled.has(file) || isVendor(file)) continue;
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
      for (const localLn of findEmptyCatchLines(rawText)) {
        if (!isWaived('unfinished-work', file)) {
          const lineNum = hunk.lines[Math.min(localLn - 1, hunk.lines.length - 1)];
          addFinding({ rule: 'unfinished-work', file, line: lineNum });
        }
      }
      NOT_IMPL_RE.lastIndex = 0;
      let m;
      while ((m = NOT_IMPL_RE.exec(codeText)) !== null) {
        if (!isWaived('unfinished-work', file)) {
          addFinding({ rule: 'unfinished-work', file, line: lineAtOffset(hunk, m.index) });
        }
      }
    }
  }

  for (const hunk of removedHunks) {
    const { file, codeText } = hunk;
    if (snapshotHandled.has(file) || isVendor(file) || deletedFiles.has(file)) continue;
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

  const combinedDiff = chunks.join('\n');
  const parsed = parseUnifiedDiff(combinedDiff);

  // Build whole-file before/after snapshots for every non-deleted touched code/test file.
  const fileSnapshots = new Map();
  for (const rel of parsed.touchedFiles) {
    if (parsed.deletedFiles.has(rel)) continue;
    if (!isTestFile(rel) && !(JS_TS_EXT_RE.test(rel) && /^(?:apps|packages|scripts)\//.test(rel))) continue;
    if (DEFAULT_SELF_EXEMPT_PATHS.has(rel) || rel.startsWith('packages/vben/')) continue;

    const abs = resolve(root, rel);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) continue;

    const inBase = runGit(root, ['ls-tree', '-z', base, '--', rel]);
    if (inBase === null) {
      return { exitCode: 2, ok: false, error: `Failed to inspect baseline tree for ${rel}`, findings: [] };
    }
    let beforeText = '';
    if (inBase.length > 0) {
      const shown = runGit(root, ['show', `${base}:${rel}`]);
      if (shown === null) {
        return { exitCode: 2, ok: false, error: `Failed to read baseline file content: ${rel}`, findings: [] };
      }
      beforeText = shown;
    }
    let afterText;
    try {
      afterText = readFileSync(abs, 'utf8');
    } catch {
      return { exitCode: 2, ok: false, error: `Failed to read working tree file: ${rel}`, findings: [] };
    }
    fileSnapshots.set(rel, { beforeText, afterText });
  }

  const result = analyzeFloorDiff(combinedDiff, { waivers: waiverRes.waivers, nowDate, fileSnapshots });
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
