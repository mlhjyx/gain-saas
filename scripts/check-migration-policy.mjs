#!/usr/bin/env node
/**
 * 离线校验 GainOS SaaS 新增/变更的主库（Prisma）与渠道库（channels）迁移 SQL 安全策略。
 *
 * 用法：
 *   node scripts/check-migration-policy.mjs --base <已存在提交> [--head <提交>] [--repo <路径>] [--json]
 *
 * 退出码：
 *   0 - 校验通过（无确定性违规；若存在静态分析边界项会在 BOUNDARIES 中显式报告）
 *   1 - 发现一项或多项确定性策略违规
 *   2 - 命令行参数非法、基线提交不存在、缺少共同祖先（浅克隆）或仓库读取失败
 *   3 - --require-review 下仍有无法静态确认的变更
 *
 * 仅使用 Node.js 内置模块与 git，零外部依赖、不联网、不连接数据库、不接触密钥。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PRISMA_MIGRATIONS_PREFIX = 'apps/server/prisma/migrations';
const CHANNEL_PERSISTENCE_PREFIX = 'apps/server/src/channels/persistence';
const CHANNEL_SCHEMA_PATH = `${CHANNEL_PERSISTENCE_PREFIX}/channel-schema.ts`;
const CHANNEL_RUNNER_PATH = `${CHANNEL_PERSISTENCE_PREFIX}/channel-migrations.ts`;
const PRISMA_MIGRATION_SQL_RE = /^apps\/server\/prisma\/migrations\/([^/]+)\/migration\.sql$/;
const CHANNEL_MIGRATION_FILE_RE = /^apps\/server\/src\/channels\/persistence\/([^/]+-(?:migration|baseline)\.ts)$/;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function printHelp() {
  console.log(`Usage: node scripts/check-migration-policy.mjs --base <commit> [options]

Options:
  --base <ref>    Required. Existing git commit/ref to compare against (baseline history is not retroactively blocked).
  --head <ref>    Optional. Compare against a committed git ref instead of the current working tree.
  --repo <dir>    Optional. Repository root path (defaults to current git working tree).
  --require-review  Exit 3 if transaction, privilege, tenant isolation or data changes are inconclusive.
  --json          Optional. Emit structured JSON report to stdout.
  -h, --help      Show this help message.

Exit codes:
  0  Pass (zero deterministic violations; any static-analysis boundaries are reported explicitly)
  1  One or more deterministic policy violations found
  2  Invalid arguments, missing/unresolvable git ref, or git failure
  3  CI review required for unresolved SQL`);
}

function parseArgs(argv) {
  const opts = { base: null, head: null, repo: null, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--require-review') {
      opts.requireReview = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--base') {
      if (i + 1 >= argv.length) throw new UsageError('--base requires a commit or ref');
      opts.base = argv[++i];
    } else if (arg.startsWith('--base=')) {
      opts.base = arg.slice('--base='.length);
    } else if (arg === '--head') {
      if (i + 1 >= argv.length) throw new UsageError('--head requires a commit or ref');
      opts.head = argv[++i];
    } else if (arg.startsWith('--head=')) {
      opts.head = arg.slice('--head='.length);
    } else if (arg === '--repo') {
      if (i + 1 >= argv.length) throw new UsageError('--repo requires a directory path');
      opts.repo = argv[++i];
    } else if (arg.startsWith('--repo=')) {
      opts.repo = arg.slice('--repo='.length);
    } else {
      throw new UsageError(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.help && (!opts.base || !opts.base.trim())) {
    throw new UsageError('Missing required argument: --base <commit>');
  }
  return opts;
}

function runGit(repoRoot, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) return null;
    const stderr = (err && err.stderr ? String(err.stderr) : String(err)).trim();
    throw new UsageError(`git ${args.join(' ')} failed: ${stderr}`);
  }
}

function resolveRepoRoot(explicitRepo) {
  if (explicitRepo) {
    const abs = resolve(explicitRepo);
    const top = runGit(abs, ['rev-parse', '--show-toplevel']);
    return top.trim();
  }
  const cwdTop = runGit(process.cwd(), ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (cwdTop) return cwdTop.trim();
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const fallbackTop = runGit(resolve(scriptDir, '..'), ['rev-parse', '--show-toplevel']);
  return fallbackTop.trim();
}

function resolveCommit(repoRoot, ref, label) {
  const sha = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  if (!sha || !sha.trim()) {
    throw new UsageError(`${label} commit not found: ${ref} (ensure git history includes this commit)`);
  }
  return sha.trim();
}

function makeGitTreeReader(repoRoot, rev) {
  const cache = new Map();
  return {
    kind: 'git',
    rev,
    read(relPath) {
      if (cache.has(relPath)) return cache.get(relPath);
      const out = runGit(repoRoot, ['show', `${rev}:${relPath}`], { allowFail: true });
      cache.set(relPath, out);
      return out;
    },
    exists(relPath) {
      return this.read(relPath) !== null;
    },
    list(prefix) {
      const out = runGit(repoRoot, ['ls-tree', '-r', '--name-only', '-z', rev, '--', prefix], { allowFail: true });
      if (!out) return [];
      return out.split('\0').filter(Boolean);
    },
  };
}

function makeWorktreeReader(repoRoot) {
  const cache = new Map();
  return {
    kind: 'worktree',
    rev: 'WORKTREE',
    read(relPath) {
      if (cache.has(relPath)) return cache.get(relPath);
      const abs = join(repoRoot, relPath);
      if (!existsSync(abs)) {
        cache.set(relPath, null);
        return null;
      }
      const content = readFileSync(abs, 'utf8');
      cache.set(relPath, content);
      return content;
    },
    exists(relPath) {
      return existsSync(join(repoRoot, relPath));
    },
    list(prefix) {
      const out = runGit(
        repoRoot,
        ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', prefix],
        { allowFail: true },
      );
      if (!out) return [];
      const seen = new Set();
      for (const rel of out.split('\0').filter(Boolean)) {
        if (existsSync(join(repoRoot, rel))) seen.add(rel);
      }
      return [...seen].sort();
    },
  };
}

function collectDiffEntries(repoRoot, diffBase, headSha) {
  const paths = [PRISMA_MIGRATIONS_PREFIX, CHANNEL_PERSISTENCE_PREFIX];
  const diffArgs = headSha
    ? ['diff', '--name-status', '--no-renames', '-z', diffBase, headSha, '--', ...paths]
    : ['diff', '--name-status', '--no-renames', '-z', diffBase, '--', ...paths];
  const raw = runGit(repoRoot, diffArgs);
  const entries = new Map();
  const parts = raw.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const filePath = parts[i + 1];
    if (!status || !filePath) continue;
    entries.set(filePath, status[0]);
  }
  if (!headSha) {
    const untrackedRaw = runGit(
      repoRoot,
      ['ls-files', '--others', '--exclude-standard', '-z', '--', ...paths],
      { allowFail: true },
    );
    if (untrackedRaw) {
      for (const filePath of untrackedRaw.split('\0').filter(Boolean)) {
        if (!entries.has(filePath)) entries.set(filePath, 'A');
      }
    }
  }
  return entries;
}

// ============================================================================
// PostgreSQL SQL Lexer & Statement / DO-block Parser
// ============================================================================

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch.charCodeAt(0) >= 0x80;
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
}

function matchDollarQuoteTag(sql, pos) {
  if (sql[pos] !== '$') return null;
  let j = pos + 1;
  if (j < sql.length && sql[j] === '$') return '$$';
  if (j < sql.length && isIdentStart(sql[j])) {
    j++;
    while (j < sql.length && (isIdentStart(sql[j]) || (sql[j] >= '0' && sql[j] <= '9'))) j++;
    if (j < sql.length && sql[j] === '$') return sql.slice(pos, j + 1);
  }
  return null;
}

function tokenizeSql(sql, baseLine = 1) {
  const tokens = [];
  let i = 0;
  let line = baseLine;
  let col = 1;
  const len = sql.length;

  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (sql[i] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < len) {
    const ch = sql[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      advance(1);
      continue;
    }

    // Line comment --
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < len && sql[i] !== '\n') advance(1);
      continue;
    }

    // Nested block comment /* ... */
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      advance(2);
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          advance(2);
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          advance(2);
        } else {
          advance(1);
        }
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // Dollar-quoted string $tag$...$tag$
    if (ch === '$') {
      const tag = matchDollarQuoteTag(sql, i);
      if (tag) {
        advance(tag.length);
        const bodyStart = i;
        const bodyStartLine = line;
        const closeIdx = sql.indexOf(tag, i);
        if (closeIdx === -1) {
          const val = sql.slice(bodyStart);
          advance(len - i);
          tokens.push({ type: 'dollar_string', tag, value: val, line: startLine, col: startCol, bodyStartLine, unterminated: true });
        } else {
          const val = sql.slice(bodyStart, closeIdx);
          advance(closeIdx - i + tag.length);
          tokens.push({ type: 'dollar_string', tag, value: val, line: startLine, col: startCol, bodyStartLine });
        }
        continue;
      }
    }

    // Escape string E'...' or single-quoted string '...'
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'") {
      advance(2);
      let val = '';
      while (i < len) {
        if (sql[i] === '\\' && i + 1 < len) {
          val += sql[i + 1];
          advance(2);
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          val += "'";
          advance(2);
        } else if (sql[i] === "'") {
          advance(1);
          break;
        } else {
          val += sql[i];
          advance(1);
        }
      }
      tokens.push({ type: 'string', value: val, line: startLine, col: startCol, escape: true });
      continue;
    }

    if (ch === "'") {
      advance(1);
      let val = '';
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          val += "'";
          advance(2);
        } else if (sql[i] === "'") {
          advance(1);
          break;
        } else {
          val += sql[i];
          advance(1);
        }
      }
      tokens.push({ type: 'string', value: val, line: startLine, col: startCol });
      continue;
    }

    // Double-quoted identifier "..."
    if (ch === '"') {
      advance(1);
      let val = '';
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          val += '"';
          advance(2);
        } else if (sql[i] === '"') {
          advance(1);
          break;
        } else {
          val += sql[i];
          advance(1);
        }
      }
      tokens.push({ type: 'quoted_ident', value: val, line: startLine, col: startCol });
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      let raw = '';
      while (i < len && ((sql[i] >= '0' && sql[i] <= '9') || sql[i] === '.')) {
        raw += sql[i];
        advance(1);
      }
      tokens.push({ type: 'number', value: raw, line: startLine, col: startCol });
      continue;
    }

    // Unquoted identifier / keyword
    if (isIdentStart(ch)) {
      let raw = '';
      while (i < len && isIdentPart(sql[i])) {
        raw += sql[i];
        advance(1);
      }
      tokens.push({ type: 'word', value: raw, upper: raw.toUpperCase(), line: startLine, col: startCol });
      continue;
    }

    // Two-char punctuation :: or :=
    if ((ch === ':' && (sql[i + 1] === ':' || sql[i + 1] === '=')) || (ch === '<' && sql[i + 1] === '<') || (ch === '>' && sql[i + 1] === '>')) {
      const pair = ch + sql[i + 1];
      advance(2);
      tokens.push({ type: 'punct', value: pair, line: startLine, col: startCol });
      continue;
    }

    // Single-char punctuation
    advance(1);
    tokens.push({ type: 'punct', value: ch, line: startLine, col: startCol });
  }

  return tokens;
}

function isWord(tok, upper) {
  return Boolean(tok && tok.type === 'word' && tok.upper === upper);
}

function isPunct(tok, value) {
  return Boolean(tok && tok.type === 'punct' && tok.value === value);
}

function isIdentToken(tok) {
  return Boolean(tok && (tok.type === 'word' || tok.type === 'quoted_ident'));
}

function normIdent(tok) {
  if (!tok) return null;
  if (tok.type === 'quoted_ident') return tok.value;
  if (tok.type === 'word') return tok.value.toLowerCase();
  return null;
}

function parseQualifiedName(tokens, idx, defaultSchema = 'public') {
  if (!isIdentToken(tokens[idx])) return null;
  const first = normIdent(tokens[idx]);
  if (isPunct(tokens[idx + 1], '.') && isIdentToken(tokens[idx + 2])) {
    const second = normIdent(tokens[idx + 2]);
    return { schema: first, name: second, key: `${first}.${second}`, nextIdx: idx + 3 };
  }
  return { schema: defaultSchema, name: first, key: `${defaultSchema}.${first}`, nextIdx: idx + 1 };
}

function skipBalancedParens(tokens, idx) {
  if (!isPunct(tokens[idx], '(')) return idx;
  let depth = 0;
  for (let i = idx; i < tokens.length; i++) {
    if (isPunct(tokens[i], '(')) depth++;
    else if (isPunct(tokens[i], ')')) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return tokens.length;
}

function splitSqlStatements(tokens) {
  const stmts = [];
  let cur = [];
  let parenDepth = 0;
  let atomicDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (isPunct(tok, '(')) parenDepth++;
    else if (isPunct(tok, ')') && parenDepth > 0) parenDepth--;

    // PostgreSQL 14+ SQL-standard function/procedure body: BEGIN ATOMIC ... END;
    if (parenDepth === 0 && isWord(tok, 'BEGIN') && isWord(tokens[i + 1], 'ATOMIC')) {
      atomicDepth++;
    } else if (parenDepth === 0 && atomicDepth > 0 && isWord(tok, 'END')) {
      const next = tokens[i + 1];
      if (!next || isPunct(next, ';')) {
        atomicDepth--;
      }
    }

    if (isPunct(tok, ';') && parenDepth === 0 && atomicDepth === 0) {
      if (cur.length > 0) stmts.push(cur);
      cur = [];
      continue;
    }
    cur.push(tok);
  }
  if (cur.length > 0) stmts.push(cur);
  return stmts;
}

function stripPlpgsqlControlPrefix(stmtTokens) {
  let toks = stmtTokens;
  for (let guard = 0; guard < 16 && toks.length > 0; guard++) {
    // Strip <<label>>
    if (isPunct(toks[0], '<<')) {
      const closeIdx = toks.findIndex((t) => isPunct(t, '>>'));
      if (closeIdx !== -1) {
        toks = toks.slice(closeIdx + 1);
        continue;
      }
    }
    // Strip BEGIN (not BEGIN ATOMIC, not BEGIN TRANSACTION/WORK)
    if (isWord(toks[0], 'BEGIN') && !isWord(toks[1], 'ATOMIC') && !isWord(toks[1], 'TRANSACTION') && !isWord(toks[1], 'WORK')) {
      toks = toks.slice(1);
      continue;
    }
    // Strip ELSE
    if (isWord(toks[0], 'ELSE')) {
      toks = toks.slice(1);
      continue;
    }
    // Strip LOOP
    if (isWord(toks[0], 'LOOP')) {
      toks = toks.slice(1);
      continue;
    }
    // Strip EXCEPTION WHEN ... THEN or WHEN ... THEN
    if (isWord(toks[0], 'EXCEPTION') || isWord(toks[0], 'WHEN')) {
      let depth = 0;
      let thenIdx = -1;
      for (let i = 1; i < toks.length; i++) {
        if (isPunct(toks[i], '(')) depth++;
        else if (isPunct(toks[i], ')') && depth > 0) depth--;
        else if (depth === 0 && isWord(toks[i], 'THEN')) {
          thenIdx = i;
          break;
        }
      }
      if (thenIdx !== -1) {
        toks = toks.slice(thenIdx + 1);
        continue;
      }
    }
    // Strip IF / ELSIF / ELSEIF ... THEN
    if (isWord(toks[0], 'IF') || isWord(toks[0], 'ELSIF') || isWord(toks[0], 'ELSEIF')) {
      let depth = 0;
      let thenIdx = -1;
      for (let i = 1; i < toks.length; i++) {
        if (isPunct(toks[i], '(')) depth++;
        else if (isPunct(toks[i], ')') && depth > 0) depth--;
        else if (depth === 0 && isWord(toks[i], 'THEN')) {
          thenIdx = i;
          break;
        }
      }
      if (thenIdx !== -1) {
        toks = toks.slice(thenIdx + 1);
        continue;
      }
    }
    // Strip FOR / FOREACH / WHILE ... LOOP
    if (isWord(toks[0], 'FOR') || isWord(toks[0], 'FOREACH') || isWord(toks[0], 'WHILE')) {
      let depth = 0;
      let loopIdx = -1;
      for (let i = 1; i < toks.length; i++) {
        if (isPunct(toks[i], '(')) depth++;
        else if (isPunct(toks[i], ')') && depth > 0) depth--;
        else if (depth === 0 && isWord(toks[i], 'LOOP')) {
          loopIdx = i;
          break;
        }
      }
      if (loopIdx !== -1) {
        toks = toks.slice(loopIdx + 1);
        continue;
      }
    }
    // Skip pure END / END IF / END LOOP / END CASE / END label
    if (isWord(toks[0], 'END')) {
      if (
        toks.length === 1 ||
        isWord(toks[1], 'IF') ||
        isWord(toks[1], 'LOOP') ||
        isWord(toks[1], 'CASE') ||
        (toks.length === 2 && isIdentToken(toks[1]))
      ) {
        return [];
      }
    }
    break;
  }
  return toks;
}

function extractDoBlockStatements(bodySql, bodyStartLine) {
  const tokens = tokenizeSql(bodySql, bodyStartLine);
  // Skip top-level DECLARE section up to the first BEGIN at depth 0
  let startIdx = 0;
  while (startIdx < tokens.length && isPunct(tokens[startIdx], '<<')) {
    const closeIdx = tokens.findIndex((t, idx) => idx > startIdx && isPunct(t, '>>'));
    if (closeIdx === -1) break;
    startIdx = closeIdx + 1;
  }
  if (isWord(tokens[startIdx], 'DECLARE')) {
    let depth = 0;
    for (let i = startIdx + 1; i < tokens.length; i++) {
      if (isPunct(tokens[i], '(')) depth++;
      else if (isPunct(tokens[i], ')') && depth > 0) depth--;
      else if (depth === 0 && isWord(tokens[i], 'BEGIN')) {
        startIdx = i + 1;
        break;
      }
    }
  } else if (isWord(tokens[startIdx], 'BEGIN')) {
    startIdx++;
  }

  const rawStmts = splitSqlStatements(tokens.slice(startIdx));
  const out = [];
  let inNestedDeclare = false;
  for (const raw of rawStmts) {
    // Handle nested DECLARE ... BEGIN sub-block inside a DO body
    if (isWord(raw[0], 'DECLARE') || inNestedDeclare) {
      let depth = 0;
      let beginIdx = -1;
      for (let i = 0; i < raw.length; i++) {
        if (isPunct(raw[i], '(')) depth++;
        else if (isPunct(raw[i], ')') && depth > 0) depth--;
        else if (depth === 0 && isWord(raw[i], 'BEGIN')) {
          beginIdx = i;
          break;
        }
      }
      if (beginIdx === -1) {
        inNestedDeclare = true;
        continue;
      }
      inNestedDeclare = false;
      const cleaned = stripPlpgsqlControlPrefix(raw.slice(beginIdx + 1));
      if (cleaned.length > 0) out.push(cleaned);
      continue;
    }
    const cleaned = stripPlpgsqlControlPrefix(raw);
    if (cleaned.length > 0) out.push(cleaned);
  }
  return out;
}

// ============================================================================
// SQL Semantics Parsing Helpers
// ============================================================================

function parseLockTimeoutValue(tok) {
  if (!tok) return { kind: 'unknown', raw: '' };
  if (isWord(tok, 'DEFAULT')) return { kind: 'disabled', raw: 'DEFAULT' };
  if (tok.type === 'number') {
    const n = Number(tok.value);
    if (!Number.isFinite(n)) return { kind: 'unknown', raw: tok.value };
    return n > 0 ? { kind: 'positive', raw: tok.value } : { kind: 'disabled', raw: tok.value };
  }
  if (tok.type === 'string' || tok.type === 'word') {
    const raw = tok.value.trim();
    if (/^default$/i.test(raw)) return { kind: 'disabled', raw };
    const m = raw.match(/^([+-]?\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?$/i);
    if (m) {
      const n = Number(m[1]);
      return n > 0 ? { kind: 'positive', raw } : { kind: 'disabled', raw };
    }
    return { kind: 'unknown', raw };
  }
  return { kind: 'unknown', raw: String(tok.value ?? '') };
}

function parseSetLockTimeoutStatement(stmt) {
  // SET [LOCAL|SESSION] lock_timeout (= | TO) <val>
  if (isWord(stmt[0], 'SET')) {
    let i = 1;
    let isLocal = false;
    if (isWord(stmt[i], 'LOCAL')) {
      isLocal = true;
      i++;
    } else if (isWord(stmt[i], 'SESSION')) {
      i++;
    }
    const param = normIdent(stmt[i]);
    if (param !== 'lock_timeout') return null;
    i++;
    if (!isPunct(stmt[i], '=') && !isWord(stmt[i], 'TO')) return null;
    i++;
    const val = parseLockTimeoutValue(stmt[i]);
    return { kind: 'set', isLocal, value: val, line: stmt[0].line };
  }

  // RESET lock_timeout | RESET ALL
  if (isWord(stmt[0], 'RESET')) {
    const target = normIdent(stmt[1]);
    if (target === 'lock_timeout' || target === 'all') {
      return { kind: 'reset', target, line: stmt[0].line };
    }
    return null;
  }

  // SELECT/PERFORM [pg_catalog.]set_config('lock_timeout', '<val>', true|false)
  if (isWord(stmt[0], 'SELECT') || isWord(stmt[0], 'PERFORM')) {
    let i = 1;
    if (isIdentToken(stmt[i]) && normIdent(stmt[i]) === 'pg_catalog' && isPunct(stmt[i + 1], '.')) {
      i += 2;
    }
    if (!isIdentToken(stmt[i]) || normIdent(stmt[i]) !== 'set_config' || !isPunct(stmt[i + 1], '(')) {
      return null;
    }
    // Extract top-level comma args inside set_config(...)
    const args = [];
    let cur = [];
    let depth = 0;
    for (let k = i + 2; k < stmt.length; k++) {
      if (isPunct(stmt[k], '(')) {
        depth++;
        cur.push(stmt[k]);
      } else if (isPunct(stmt[k], ')')) {
        if (depth === 0) {
          if (cur.length > 0) args.push(cur);
          break;
        }
        depth--;
        cur.push(stmt[k]);
      } else if (isPunct(stmt[k], ',') && depth === 0) {
        args.push(cur);
        cur = [];
      } else {
        cur.push(stmt[k]);
      }
    }
    if (args.length < 2) return null;
    const paramTok = args[0][0];
    if (!paramTok || paramTok.type !== 'string' || paramTok.value.toLowerCase() !== 'lock_timeout') {
      return null;
    }
    const valTok = args[1][0];
    const isLocalTok = args[2]?.[0];
    const isLocal = Boolean(isLocalTok && isWord(isLocalTok, 'TRUE'));
    return {
      kind: 'set',
      isLocal,
      value: parseLockTimeoutValue(valTok),
      line: stmt[0].line,
    };
  }

  return null;
}

function classifyTransactionControl(stmt) {
  if (stmt.length === 0) return null;
  if (isWord(stmt[0], 'BEGIN')) {
    if (isWord(stmt[1], 'ATOMIC')) return null;
    return { kind: 'begin', line: stmt[0].line };
  }
  if (isWord(stmt[0], 'START') && isWord(stmt[1], 'TRANSACTION')) {
    return { kind: 'begin', line: stmt[0].line };
  }
  if (isWord(stmt[0], 'COMMIT') || isWord(stmt[0], 'END')) {
    // COMMIT [WORK|TRANSACTION] [AND [NO] CHAIN]
    let chain = false;
    for (let i = 1; i < stmt.length; i++) {
      if (isWord(stmt[i], 'AND') && isWord(stmt[i + 1], 'CHAIN')) chain = true;
    }
    return { kind: 'commit', chain, line: stmt[0].line };
  }
  if (isWord(stmt[0], 'ROLLBACK') || isWord(stmt[0], 'ABORT')) {
    // ROLLBACK TO [SAVEPOINT] sp stays in current tx
    if (isWord(stmt[0], 'ROLLBACK') && (isWord(stmt[1], 'TO') || (isWord(stmt[1], 'WORK') && isWord(stmt[2], 'TO')) || (isWord(stmt[1], 'TRANSACTION') && isWord(stmt[2], 'TO')))) {
      return { kind: 'savepoint_rollback', line: stmt[0].line };
    }
    let chain = false;
    for (let i = 1; i < stmt.length; i++) {
      if (isWord(stmt[i], 'AND') && isWord(stmt[i + 1], 'CHAIN')) chain = true;
    }
    return { kind: 'rollback', chain, line: stmt[0].line };
  }
  if (isWord(stmt[0], 'SAVEPOINT') || isWord(stmt[0], 'RELEASE')) {
    return { kind: 'savepoint', line: stmt[0].line };
  }
  return null;
}

function isNonTransactionalStatement(stmt) {
  if (isWord(stmt[0], 'VACUUM')) return 'VACUUM';
  if (isWord(stmt[0], 'CREATE')) {
    let i = 1;
    if (isWord(stmt[i], 'UNIQUE')) i++;
    if (isWord(stmt[i], 'INDEX') && isWord(stmt[i + 1], 'CONCURRENTLY')) {
      return 'CREATE INDEX CONCURRENTLY';
    }
  }
  if (isWord(stmt[0], 'DROP') && isWord(stmt[1], 'INDEX') && isWord(stmt[2], 'CONCURRENTLY')) {
    return 'DROP INDEX CONCURRENTLY';
  }
  if (isWord(stmt[0], 'REINDEX')) {
    for (let i = 1; i < Math.min(stmt.length, 6); i++) {
      if (isWord(stmt[i], 'CONCURRENTLY')) return 'REINDEX CONCURRENTLY';
    }
  }
  return null;
}

function isLockAcquiringStatement(stmt) {
  if (stmt.length === 0) return false;
  const first = stmt[0];
  if (first.type !== 'word') return false;
  switch (first.upper) {
    case 'CREATE':
    case 'ALTER':
    case 'DROP':
    case 'TRUNCATE':
    case 'LOCK':
    case 'GRANT':
    case 'REVOKE':
    case 'INSERT':
    case 'UPDATE':
    case 'DELETE':
    case 'MERGE':
    case 'CLUSTER':
    case 'REINDEX':
    case 'REFRESH':
    case 'COMMENT':
    case 'SECURITY':
      return true;
    case 'WITH':
      // CTE modifying data (INSERT/UPDATE/DELETE) acquires locks
      return stmt.some((t) => t.type === 'word' && (t.upper === 'INSERT' || t.upper === 'UPDATE' || t.upper === 'DELETE' || t.upper === 'MERGE'));
    default:
      return false;
  }
}

function parseCreateTable(stmt, defaultSchema) {
  if (!isWord(stmt[0], 'CREATE')) return null;
  let i = 1;
  let isTemp = false;
  while (i < stmt.length) {
    if (isWord(stmt[i], 'GLOBAL') || isWord(stmt[i], 'LOCAL') || isWord(stmt[i], 'UNLOGGED')) {
      i++;
    } else if (isWord(stmt[i], 'TEMP') || isWord(stmt[i], 'TEMPORARY')) {
      isTemp = true;
      i++;
    } else {
      break;
    }
  }
  if (!isWord(stmt[i], 'TABLE')) return null;
  i++;
  let ifNotExists = false;
  if (isWord(stmt[i], 'IF') && isWord(stmt[i + 1], 'NOT') && isWord(stmt[i + 2], 'EXISTS')) {
    ifNotExists = true;
    i += 3;
  }
  const tbl = parseQualifiedName(stmt, i, defaultSchema);
  if (!tbl) return null;
  return { table: tbl.key, schema: tbl.schema, name: tbl.name, nextIdx: tbl.nextIdx, isTemp, ifNotExists, line: stmt[0].line };
}

function validateSearchPathSpec(spec) {
  if (!spec) {
    return { safe: false, reason: 'missing SET search_path' };
  }
  if (spec.kind === 'from_current') {
    return { safe: false, reason: 'SET search_path FROM CURRENT is session-dependent, not fixed' };
  }
  if (spec.kind === 'reset') {
    return { safe: false, reason: 'RESET search_path restores unsafe default search_path' };
  }
  if (spec.kind !== 'list' || spec.items.length === 0) {
    return { safe: false, reason: 'empty/invalid SET search_path clause' };
  }

  // SET search_path = '' (single empty string literal) -> safest empty search_path in PostgreSQL
  if (spec.items.length === 1 && spec.items[0].type === 'string' && spec.items[0].value === '') {
    return { safe: true, normalized: "''" };
  }

  const schemas = [];
  for (const item of spec.items) {
    if (item.type === 'word') {
      const lower = item.value.toLowerCase();
      if (lower === 'default') {
        return { safe: false, reason: 'SET search_path = DEFAULT uses unsafe default search_path' };
      }
      schemas.push(lower);
    } else if (item.type === 'quoted_ident' || item.type === 'string') {
      const val = item.value;
      if (val === '' || /[,\s]/.test(val)) {
        return {
          safe: false,
          reason: `schema entry ${JSON.stringify(val)} is not a clean schema identifier (in PostgreSQL, 'pg_catalog, public, pg_temp' as a single string is one literal schema name, not a list)`,
        };
      }
      schemas.push(val);
    } else {
      return { safe: false, reason: `unexpected token in search_path: ${item.value}` };
    }
  }

  if (schemas.some((s) => s.toLowerCase() === '$user')) {
    return { safe: false, reason: 'search_path contains dynamic "$user"' };
  }
  if (schemas[0] !== 'pg_catalog') {
    return { safe: false, reason: `search_path must start with pg_catalog (got: ${schemas.join(', ')})` };
  }
  const pgTempIndex = schemas.indexOf('pg_temp');
  if (pgTempIndex === -1) {
    return {
      safe: false,
      reason: `search_path omits trailing pg_temp (got: ${schemas.join(', ')}; PostgreSQL implicitly searches pg_temp first unless pg_temp is listed last)`,
    };
  }
  if (pgTempIndex !== schemas.length - 1 || schemas.lastIndexOf('pg_temp') !== schemas.length - 1) {
    return { safe: false, reason: `pg_temp must appear only at the end of search_path (got: ${schemas.join(', ')})` };
  }
  return { safe: true, normalized: schemas.join(', ') };
}

const PG_TYPE_ALIASES = new Map([
  ['int', 'integer'],
  ['int4', 'integer'],
  ['int2', 'smallint'],
  ['int8', 'bigint'],
  ['bool', 'boolean'],
  ['float4', 'real'],
  ['float8', 'double precision'],
  ['varchar', 'character varying'],
  ['char', 'character'],
  ['timestamptz', 'timestamp with time zone'],
  ['timetz', 'time with time zone'],
  ['decimal', 'numeric'],
]);

const PG_PARAM_MODES = new Set(['IN', 'OUT', 'INOUT', 'VARIADIC']);

function normalizeParamType(paramToks) {
  // Strip leading IN/OUT/INOUT/VARIADIC
  let i = 0;
  while (i < paramToks.length && paramToks[i].type === 'word' && PG_PARAM_MODES.has(paramToks[i].upper)) {
    i++;
  }
  // Strip trailing DEFAULT / = ...
  let end = paramToks.length;
  let depth = 0;
  for (let k = i; k < paramToks.length; k++) {
    if (isPunct(paramToks[k], '(')) depth++;
    else if (isPunct(paramToks[k], ')') && depth > 0) depth--;
    else if (depth === 0 && (isWord(paramToks[k], 'DEFAULT') || isPunct(paramToks[k], '='))) {
      end = k;
      break;
    }
  }
  const core = paramToks.slice(i, end);
  if (core.length === 0) return '';
  // Heuristic: if first token is an identifier and there is another type token after it (not a multi-word PG type prefix like double/character/timestamp/time/bit/national/setof), strip param name.
  const multiWordTypeStarts = new Set([
    'DOUBLE', 'CHARACTER', 'TIMESTAMP', 'TIME', 'BIT', 'NATIONAL', 'SETOF', 'VARYING', 'WITHOUT', 'WITH', 'PRECISION',
  ]);
  let typeToks = core;
  if (
    core.length >= 2 &&
    isIdentToken(core[0]) &&
    !isPunct(core[1], '(') &&
    !isPunct(core[1], '[') &&
    !isPunct(core[1], '.') &&
    !(core[0].type === 'word' && multiWordTypeStarts.has(core[0].upper))
  ) {
    typeToks = core.slice(1);
  }
  // Drop precision parens like varchar(32) -> varchar, keep array brackets []
  const cleaned = [];
  for (let k = 0; k < typeToks.length; k++) {
    if (isPunct(typeToks[k], '(')) {
      k = skipBalancedParens(typeToks, k) - 1;
      continue;
    }
    cleaned.push(typeToks[k].type === 'word' ? typeToks[k].value.toLowerCase() : typeToks[k].value);
  }
  let joined = cleaned.join(' ').replace(/\s*\[\s*\]/g, '[]').trim();
  const isArr = joined.endsWith('[]');
  const base = isArr ? joined.slice(0, -2).trim() : joined;
  const canonical = PG_TYPE_ALIASES.get(base) ?? base;
  return isArr ? `${canonical}[]` : canonical;
}

function parseFunctionOrProcedureStmt(stmt, defaultSchema) {
  let mode = null;
  let i = 0;
  let orReplace = false;
  if (isWord(stmt[0], 'CREATE')) {
    i = 1;
    if (isWord(stmt[i], 'OR') && isWord(stmt[i + 1], 'REPLACE')) {
      orReplace = true;
      i += 2;
    }
    if (isWord(stmt[i], 'FUNCTION') || isWord(stmt[i], 'PROCEDURE')) {
      mode = 'create';
      i++;
    }
  } else if (isWord(stmt[0], 'ALTER')) {
    if (isWord(stmt[1], 'FUNCTION') || isWord(stmt[1], 'PROCEDURE')) {
      mode = 'alter';
      i = 2;
    }
  }
  if (!mode) return null;

  const fnObj = parseQualifiedName(stmt, i, defaultSchema);
  if (!fnObj) return null;
  i = fnObj.nextIdx;

  // Build normalized signature key (schema.name(type1,type2,...)) so overloaded functions do not collide
  let hasParams = false;
  let paramSig = '';
  if (isPunct(stmt[i], '(')) {
    hasParams = true;
    const endParamIdx = skipBalancedParens(stmt, i);
    const paramToks = stmt.slice(i + 1, endParamIdx - 1);
    const paramList = splitTopLevelCommaActions(paramToks)
      .filter((p) => !(p[0]?.type === 'word' && p[0].upper === 'OUT'))
      .map(normalizeParamType)
      .filter(Boolean);
    paramSig = `(${paramList.join(',')})`;
    i = endParamIdx;
  }

  let security = null; // 'definer' | 'invoker' | null
  let searchPathSpec = null; // { kind: 'list', items } | { kind: 'from_current' } | { kind: 'reset' } | null
  let parenDepth = 0;
  let atomicDepth = 0;

  while (i < stmt.length) {
    const tok = stmt[i];
    if (isPunct(tok, '(')) {
      parenDepth++;
      i++;
      continue;
    }
    if (isPunct(tok, ')')) {
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }
    if (parenDepth > 0) {
      i++;
      continue;
    }

    // Skip PG 14+ BEGIN ATOMIC ... END function body
    if (isWord(tok, 'BEGIN') && isWord(stmt[i + 1], 'ATOMIC')) {
      atomicDepth++;
      i += 2;
      continue;
    }
    if (atomicDepth > 0) {
      if (isWord(tok, 'END') && (!stmt[i + 1] || isPunct(stmt[i + 1], ';'))) {
        atomicDepth--;
      }
      i++;
      continue;
    }

    // PG 14+ single-expression SQL body: RETURN <expr>
    if (isWord(tok, 'RETURN')) {
      break;
    }

    // Skip AS <dollar_string|string> [ , <string> ] body so body text isn't misread as function attributes
    if (isWord(tok, 'AS') && (stmt[i + 1]?.type === 'dollar_string' || stmt[i + 1]?.type === 'string')) {
      i += 2;
      if (isPunct(stmt[i], ',') && (stmt[i + 1]?.type === 'dollar_string' || stmt[i + 1]?.type === 'string')) {
        i += 2;
      }
      continue;
    }

    // [EXTERNAL] SECURITY DEFINER | INVOKER
    if (isWord(tok, 'SECURITY')) {
      if (isWord(stmt[i + 1], 'DEFINER')) {
        security = 'definer';
        i += 2;
        continue;
      }
      if (isWord(stmt[i + 1], 'INVOKER')) {
        security = 'invoker';
        i += 2;
        continue;
      }
    }

    // SET search_path (= | TO) ... | SET search_path FROM CURRENT
    if (isWord(tok, 'SET') && normIdent(stmt[i + 1]) === 'search_path') {
      if (isWord(stmt[i + 2], 'FROM') && isWord(stmt[i + 3], 'CURRENT')) {
        searchPathSpec = { kind: 'from_current' };
        i += 4;
        continue;
      }
      if (isPunct(stmt[i + 2], '=') || isWord(stmt[i + 2], 'TO')) {
        let j = i + 3;
        const items = [];
        if (j < stmt.length) {
          items.push(stmt[j]);
          j++;
          while (j < stmt.length && isPunct(stmt[j], ',')) {
            j++;
            if (j < stmt.length) {
              items.push(stmt[j]);
              j++;
            }
          }
        }
        searchPathSpec = { kind: 'list', items };
        i = j;
        continue;
      }
    }

    // RESET search_path | RESET ALL
    if (isWord(tok, 'RESET')) {
      const target = normIdent(stmt[i + 1]);
      if (target === 'search_path' || target === 'all') {
        searchPathSpec = { kind: 'reset' };
        i += 2;
        continue;
      }
    }

    i++;
  }

  return {
    mode,
    orReplace,
    fnKey: fnObj.key,
    hasParams,
    signature: hasParams ? `${fnObj.key}${paramSig}` : fnObj.key,
    security,
    searchPathSpec,
    line: stmt[0].line,
  };
}

function splitTopLevelCommaActions(tokens) {
  const actions = [];
  let cur = [];
  let depth = 0;
  for (const tok of tokens) {
    if (isPunct(tok, '(')) {
      depth++;
      cur.push(tok);
    } else if (isPunct(tok, ')')) {
      if (depth > 0) depth--;
      cur.push(tok);
    } else if (isPunct(tok, ',') && depth === 0) {
      if (cur.length > 0) actions.push(cur);
      cur = [];
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) actions.push(cur);
  return actions;
}

function hasTopLevelNotValid(tokens, startIdx = 0) {
  let depth = 0;
  for (let i = startIdx; i < tokens.length; i++) {
    if (isPunct(tokens[i], '(')) depth++;
    else if (isPunct(tokens[i], ')') && depth > 0) depth--;
    else if (depth === 0 && isWord(tokens[i], 'NOT') && isWord(tokens[i + 1], 'VALID')) {
      return true;
    }
  }
  return false;
}

function parseAlterTableAction(action) {
  if (action.length === 0) return null;
  const line = action[0].line;

  // VALIDATE CONSTRAINT <name>
  if (isWord(action[0], 'VALIDATE') && isWord(action[1], 'CONSTRAINT')) {
    return {
      kind: 'validate_constraint',
      constraintName: normIdent(action[2]),
      acquiresAccessExclusive: false,
      line,
    };
  }

  // DROP CONSTRAINT [IF EXISTS] <name>
  if (isWord(action[0], 'DROP') && isWord(action[1], 'CONSTRAINT')) {
    let i = 2;
    if (isWord(action[i], 'IF') && isWord(action[i + 1], 'EXISTS')) i += 2;
    return {
      kind: 'drop_constraint',
      constraintName: normIdent(action[i]),
      acquiresAccessExclusive: true,
      line,
    };
  }

  // RENAME CONSTRAINT <old> TO <new>
  if (isWord(action[0], 'RENAME') && isWord(action[1], 'CONSTRAINT')) {
    const oldName = normIdent(action[2]);
    const newName = isWord(action[3], 'TO') ? normIdent(action[4]) : null;
    return {
      kind: 'rename_constraint',
      oldName,
      newName,
      acquiresAccessExclusive: true,
      line,
    };
  }

  // ADD ...
  if (isWord(action[0], 'ADD')) {
    const second = action[1];
    const isExplicitColumn = isWord(second, 'COLUMN');
    const isTableConstraint =
      !isExplicitColumn &&
      (isWord(second, 'CONSTRAINT') ||
        isWord(second, 'CHECK') ||
        isWord(second, 'FOREIGN') ||
        isWord(second, 'PRIMARY') ||
        isWord(second, 'UNIQUE') ||
        isWord(second, 'EXCLUDE'));

    if (isTableConstraint) {
      let i = 1;
      let constraintName = null;
      if (isWord(action[i], 'CONSTRAINT')) {
        constraintName = normIdent(action[i + 1]);
        i += 2;
      }
      if (isWord(action[i], 'CHECK')) {
        return {
          kind: 'add_table_constraint',
          constraintType: 'CHECK',
          constraintName,
          notValid: hasTopLevelNotValid(action, i + 1),
          acquiresAccessExclusive: true,
          line,
        };
      }
      if (isWord(action[i], 'FOREIGN') && isWord(action[i + 1], 'KEY')) {
        return {
          kind: 'add_table_constraint',
          constraintType: 'FOREIGN KEY',
          constraintName,
          notValid: hasTopLevelNotValid(action, i + 2),
          acquiresAccessExclusive: true,
          line,
        };
      }
      // UNIQUE / PRIMARY KEY / EXCLUDE -> not governed by NOT VALID rule
      return {
        kind: 'add_other_constraint',
        constraintType: second?.upper ?? 'OTHER',
        constraintName,
        acquiresAccessExclusive: true,
        line,
      };
    }

    // ADD [COLUMN] [IF NOT EXISTS] col_name data_type [inline constraints...]
    let i = isExplicitColumn ? 2 : 1;
    if (isWord(action[i], 'IF') && isWord(action[i + 1], 'NOT') && isWord(action[i + 2], 'EXISTS')) {
      i += 3;
    }
    const colName = normIdent(action[i]);
    i++; // move past colName to data type + inline column constraints

    // Scan top-level inline CHECK (...) and REFERENCES ... on this ADD COLUMN action
    const inlineConstraints = [];
    let depth = 0;
    let pendingConstraintName = null;
    for (let k = i; k < action.length; k++) {
      const tok = action[k];
      if (isPunct(tok, '(')) {
        depth++;
        continue;
      }
      if (isPunct(tok, ')')) {
        if (depth > 0) depth--;
        continue;
      }
      if (depth > 0) continue;

      if (isWord(tok, 'CONSTRAINT')) {
        pendingConstraintName = normIdent(action[k + 1]);
        k++;
        continue;
      }

      if (isWord(tok, 'CHECK') && isPunct(action[k + 1], '(')) {
        const afterParen = skipBalancedParens(action, k + 1);
        // Check if NOT VALID appears before next constraint clause
        let notValid = false;
        let scan = afterParen;
        while (scan < action.length) {
          if (isWord(action[scan], 'NO') && isWord(action[scan + 1], 'INHERIT')) {
            scan += 2;
            continue;
          }
          if (isWord(action[scan], 'NOT') && isWord(action[scan + 1], 'VALID')) {
            notValid = true;
            scan += 2;
            break;
          }
          break;
        }
        inlineConstraints.push({
          constraintType: 'CHECK',
          constraintName: pendingConstraintName,
          notValid,
          column: colName,
          line: tok.line,
        });
        pendingConstraintName = null;
        k = afterParen - 1;
        continue;
      }

      if (isWord(tok, 'REFERENCES')) {
        // Scan forward at depth 0 until next inline constraint keyword or end
        let scan = k + 1;
        let notValid = false;
        let subDepth = 0;
        while (scan < action.length) {
          if (isPunct(action[scan], '(')) subDepth++;
          else if (isPunct(action[scan], ')') && subDepth > 0) subDepth--;
          else if (subDepth === 0) {
            if (isWord(action[scan], 'NOT') && isWord(action[scan + 1], 'VALID')) {
              notValid = true;
              break;
            }
            if (
              isWord(action[scan], 'CONSTRAINT') ||
              isWord(action[scan], 'CHECK') ||
              isWord(action[scan], 'DEFAULT') ||
              isWord(action[scan], 'PRIMARY') ||
              isWord(action[scan], 'UNIQUE') ||
              isWord(action[scan], 'GENERATED') ||
              isWord(action[scan], 'COLLATE') ||
              (isWord(action[scan], 'NOT') && isWord(action[scan + 1], 'NULL'))
            ) {
              break;
            }
          }
          scan++;
        }
        inlineConstraints.push({
          constraintType: 'FOREIGN KEY',
          constraintName: pendingConstraintName,
          notValid,
          column: colName,
          line: tok.line,
        });
        pendingConstraintName = null;
        continue;
      }

      if (
        isWord(tok, 'NOT') ||
        isWord(tok, 'NULL') ||
        isWord(tok, 'DEFAULT') ||
        isWord(tok, 'UNIQUE') ||
        isWord(tok, 'PRIMARY') ||
        isWord(tok, 'GENERATED')
      ) {
        pendingConstraintName = null;
      }
    }

    return {
      kind: 'add_column',
      column: colName,
      inlineConstraints,
      acquiresAccessExclusive: true,
      line,
    };
  }

  // ALTER [COLUMN] col SET NOT NULL / TYPE / ...
  if (isWord(action[0], 'ALTER')) {
    let i = 1;
    if (isWord(action[i], 'COLUMN')) i++;
    const colName = normIdent(action[i]);
    i++;
    const isSetNotNull = isWord(action[i], 'SET') && isWord(action[i + 1], 'NOT') && isWord(action[i + 2], 'NULL');
    const isLightMetadata =
      (isWord(action[i], 'SET') && (isWord(action[i + 1], 'STATISTICS') || isWord(action[i + 1], 'STORAGE') || isWord(action[i + 1], 'COMPRESSION')));
    return {
      kind: isSetNotNull ? 'alter_column_set_not_null' : 'alter_column',
      column: colName,
      acquiresAccessExclusive: !isLightMetadata,
      line,
    };
  }

  // DROP [COLUMN] / ENABLE|DISABLE|FORCE ROW LEVEL SECURITY / RENAME / OWNER / SET SCHEMA
  if (
    isWord(action[0], 'DROP') ||
    isWord(action[0], 'RENAME') ||
    isWord(action[0], 'OWNER') ||
    ((isWord(action[0], 'ENABLE') || isWord(action[0], 'DISABLE') || isWord(action[0], 'FORCE') || isWord(action[0], 'NO')) &&
      action.some((t) => isWord(t, 'SECURITY')))
  ) {
    return { kind: 'alter_other_ae', acquiresAccessExclusive: true, line };
  }

  return { kind: 'alter_other', acquiresAccessExclusive: false, line };
}

function parseAlterTableStatement(stmt, defaultSchema) {
  if (!isWord(stmt[0], 'ALTER') || !isWord(stmt[1], 'TABLE')) return null;
  let i = 2;
  if (isWord(stmt[i], 'IF') && isWord(stmt[i + 1], 'EXISTS')) i += 2;
  if (isWord(stmt[i], 'ONLY')) i++;
  const tbl = parseQualifiedName(stmt, i, defaultSchema);
  if (!tbl) return null;
  i = tbl.nextIdx;
  if (isPunct(stmt[i], '*')) i++;

  const rawActions = splitTopLevelCommaActions(stmt.slice(i));
  const actions = rawActions.map(parseAlterTableAction).filter(Boolean);
  return { table: tbl.key, schema: tbl.schema, name: tbl.name, actions, rawActions, line: stmt[0].line };
}

function inspectExecuteStatement(stmt, defaultSchema) {
  // Inside DO $$: EXECUTE <expr> [INTO ...] [USING ...]
  if (!isWord(stmt[0], 'EXECUTE')) return null;
  const line = stmt[0].line;

  // Case 1: EXECUTE format('<template>', ...)
  if (isWord(stmt[1], 'FORMAT') && isPunct(stmt[2], '(') && stmt[3]?.type === 'string') {
    const template = stmt[3].value;
    // Check if it is a known benign RLS / policy / grant / revoke / drop-constraint template
    const normalized = template.trim().replace(/\s+/g, ' ');
    const dropMatch = normalized.match(
      /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([A-Za-z0-9_."]+)\s+DROP\s+CONSTRAINT\b/i,
    );
    if (dropMatch && !dropMatch[1].includes('%')) {
      const toks = tokenizeSql(dropMatch[1]);
      const tbl = parseQualifiedName(toks, 0, defaultSchema);
      return {
        kind: 'benign_drop_constraint',
        table: tbl?.key ?? null,
        line,
        template: normalized,
      };
    }
    const isBenignRlsOrGrant =
      /^(?:ALTER\s+TABLE\s+\S+\s+(?:ENABLE|FORCE|DISABLE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY|(?:CREATE|DROP)\s+POLICY\b|(?:GRANT|REVOKE)\s+|COMMENT\s+ON\b)/i.test(
        normalized,
      );
    if (isBenignRlsOrGrant) {
      return { kind: 'benign', line, template: normalized };
    }
    const isPolicySensitive =
      /\b(?:ADD\s+CONSTRAINT|ADD\s+COLUMN|VALIDATE\s+CONSTRAINT|CHECK\s*\(|FOREIGN\s+KEY|REFERENCES|SECURITY\s+DEFINER|CREATE(?:\s+OR\s+REPLACE)?\s+(?:FUNCTION|PROCEDURE)|ALTER\s+(?:FUNCTION|PROCEDURE)|lock_timeout)\b/i.test(
        normalized,
      );
    if (isPolicySensitive) {
      return { kind: 'boundary_dynamic_sql', line, detail: `EXECUTE format(${JSON.stringify(normalized.slice(0, 120))})` };
    }
    return { kind: 'benign', line, template: normalized };
  }

  // Case 2: EXECUTE '<static SQL literal>' (only if no || concat or USING placeholders)
  if (stmt.length === 2 && (stmt[1]?.type === 'string' || stmt[1]?.type === 'dollar_string')) {
    return { kind: 'static_sql', sql: stmt[1].value, line };
  }

  // Case 3: Dynamic SQL expression/variable
  return {
    kind: 'boundary_dynamic_sql',
    line,
    detail: `EXECUTE ${stmt.slice(1, 8).map((t) => t.value).join(' ')}`,
  };
}

// ============================================================================
// Zero-Dependency TypeScript Lexer & Channel Migration Extractor
// ============================================================================

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'of', 'await', 'yield', 'else',
]);
const REGEX_PREV_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '=', '?', '!', '&&', '||', '??', '+', '-', '*', '%', '=>', '==', '===', '!=', '!==', '<', '<=', '>', '>=',
]);

function tokenizeTs(code) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const len = code.length;

  const adv = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (code[i] === '\n') line++;
      i++;
    }
  };

  const canStartRegex = () => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.type === 'word' && REGEX_PREV_KEYWORDS.has(prev.value)) return true;
    if (prev.type === 'punct' && REGEX_PREV_PUNCTS.has(prev.value)) return true;
    return false;
  };

  while (i < len) {
    const ch = code[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      adv(1);
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      while (i < len && code[i] !== '\n') adv(1);
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      adv(2);
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) adv(1);
      if (i < len) adv(2);
      continue;
    }
    const startLine = line;

    // Regex literal
    if (ch === '/' && canStartRegex()) {
      adv(1);
      let inClass = false;
      while (i < len) {
        if (code[i] === '\\' && i + 1 < len) {
          adv(2);
        } else if (code[i] === '[') {
          inClass = true;
          adv(1);
        } else if (code[i] === ']' && inClass) {
          inClass = false;
          adv(1);
        } else if (code[i] === '/' && !inClass) {
          adv(1);
          while (i < len && /[a-z]/i.test(code[i])) adv(1);
          break;
        } else if (code[i] === '\n') {
          break;
        } else {
          adv(1);
        }
      }
      tokens.push({ type: 'regex', value: '/regex/', line: startLine });
      continue;
    }

    // String literal '...' or "..."
    if (ch === "'" || ch === '"') {
      const quote = ch;
      adv(1);
      let cooked = '';
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\' && i + 1 < len) {
          const esc = code[i + 1];
          if (esc === 'n') { cooked += '\n'; adv(2); }
          else if (esc === 'r') { cooked += '\r'; adv(2); }
          else if (esc === 't') { cooked += '\t'; adv(2); }
          else if (esc === '\\' || esc === "'" || esc === '"') { cooked += esc; adv(2); }
          else if (esc === 'x' && i + 3 < len) { cooked += String.fromCharCode(parseInt(code.slice(i + 2, i + 4), 16)); adv(4); }
          else if (esc === 'u' && code[i + 2] === '{') {
            const close = code.indexOf('}', i + 3);
            if (close !== -1) {
              cooked += String.fromCodePoint(parseInt(code.slice(i + 3, close), 16));
              adv(close - i + 1);
            } else {
              cooked += esc; adv(2);
            }
          } else if (esc === 'u' && i + 5 < len) {
            cooked += String.fromCharCode(parseInt(code.slice(i + 2, i + 6), 16));
            adv(6);
          } else {
            cooked += esc; adv(2);
          }
        } else {
          cooked += code[i];
          adv(1);
        }
      }
      if (i < len) adv(1);
      tokens.push({ type: 'string', value: cooked, raw: cooked, line: startLine });
      continue;
    }

    // Template literal `...` (note: handles simple interpolation detection)
    if (ch === '`') {
      adv(1);
      let raw = '';
      let cooked = '';
      let hasInterpolation = false;
      const parts = []; // alternating string chunks & expression token arrays if interpolated
      while (i < len && code[i] !== '`') {
        if (code[i] === '$' && code[i + 1] === '{') {
          hasInterpolation = true;
          parts.push({ kind: 'text', raw, cooked });
          raw = '';
          cooked = '';
          adv(2);
          // Read balanced {...} expression text
          const exprStart = i;
          let depth = 1;
          while (i < len && depth > 0) {
            if (code[i] === '{') depth++;
            else if (code[i] === '}') depth--;
            else if (code[i] === "'" || code[i] === '"') {
              const q = code[i];
              adv(1);
              while (i < len && code[i] !== q) {
                if (code[i] === '\\' && i + 1 < len) adv(2);
                else adv(1);
              }
            }
            if (depth > 0) adv(1);
          }
          const exprText = code.slice(exprStart, i);
          if (i < len && code[i] === '}') adv(1);
          parts.push({ kind: 'expr', text: exprText });
          continue;
        }
        if (code[i] === '\\' && i + 1 < len) {
          raw += code[i] + code[i + 1];
          const esc = code[i + 1];
          if (esc === 'n') cooked += '\n';
          else if (esc === 'r') cooked += '\r';
          else if (esc === 't') cooked += '\t';
          else if (esc === '\\' || esc === '`' || esc === '$') cooked += esc;
          else cooked += esc;
          adv(2);
        } else {
          raw += code[i];
          cooked += code[i];
          adv(1);
        }
      }
      if (i < len && code[i] === '`') adv(1);
      if (hasInterpolation) {
        parts.push({ kind: 'text', raw, cooked });
        tokens.push({ type: 'template_interp', parts, line: startLine });
      } else {
        tokens.push({ type: 'template', raw, value: cooked, line: startLine });
      }
      continue;
    }

    // Number
    if (ch >= '0' && ch <= '9') {
      let num = '';
      while (i < len && /[0-9a-fA-FxXoObB._]/.test(code[i])) {
        num += code[i];
        adv(1);
      }
      tokens.push({ type: 'number', value: num, line: startLine });
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_$]/.test(ch)) {
      let word = '';
      while (i < len && /[A-Za-z0-9_$]/.test(code[i])) {
        word += code[i];
        adv(1);
      }
      tokens.push({ type: 'word', value: word, line: startLine });
      continue;
    }

    // Multi-char punct
    const three = code.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '...') {
      adv(3);
      tokens.push({ type: 'punct', value: three, line: startLine });
      continue;
    }
    const two = code.slice(i, i + 2);
    if (['=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.'].includes(two)) {
      adv(2);
      tokens.push({ type: 'punct', value: two, line: startLine });
      continue;
    }

    adv(1);
    tokens.push({ type: 'punct', value: ch, line: startLine });
  }
  return tokens;
}

function parseTsImportsAndConsts(filePath, reader, moduleCache = new Map()) {
  if (moduleCache.has(filePath)) return moduleCache.get(filePath);
  const text = reader.read(filePath);
  if (text === null) {
    const missing = { ok: false, error: `File not found: ${filePath}`, imports: new Map(), consts: new Map(), tokens: [] };
    moduleCache.set(filePath, missing);
    return missing;
  }
  const tokens = tokenizeTs(text);
  const imports = new Map(); // localName -> { fromPath, importedName }
  const constExprs = new Map(); // name -> { tokens, line }

  for (let i = 0; i < tokens.length; i++) {
    // import [type] { a [as b], ... } from './foo.js';
    if (tokens[i].type === 'word' && tokens[i].value === 'import') {
      let j = i + 1;
      if (tokens[j]?.type === 'word' && tokens[j].value === 'type') {
        continue;
      }
      if (tokens[j]?.type === 'punct' && tokens[j].value === '{') {
        j++;
        const specifiers = [];
        while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === '}')) {
          if (tokens[j].type === 'word' && tokens[j].value === 'type') {
            j++;
          }
          if (tokens[j]?.type === 'word') {
            const importedName = tokens[j].value;
            let localName = importedName;
            j++;
            if (tokens[j]?.type === 'word' && tokens[j].value === 'as' && tokens[j + 1]?.type === 'word') {
              localName = tokens[j + 1].value;
              j += 2;
            }
            specifiers.push({ importedName, localName });
          } else {
            j++;
          }
          if (tokens[j]?.type === 'punct' && tokens[j].value === ',') j++;
        }
        if (tokens[j]?.type === 'punct' && tokens[j].value === '}') j++;
        if (tokens[j]?.type === 'word' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
          const specPath = tokens[j + 1].value;
          if (specPath.startsWith('.')) {
            const dir = posix.dirname(filePath);
            let resolved = posix.normalize(posix.join(dir, specPath));
            if (resolved.endsWith('.js')) resolved = resolved.slice(0, -3) + '.ts';
            else if (!resolved.endsWith('.ts')) resolved += '.ts';
            for (const sp of specifiers) {
              imports.set(sp.localName, { fromPath: resolved, importedName: sp.importedName });
            }
          }
          i = j + 1;
        }
      }
      continue;
    }

    // [export] const NAME [: Type] = <expr>;
    if (
      (tokens[i].type === 'word' && tokens[i].value === 'const') &&
      (i === 0 || !(tokens[i - 1].type === 'word' && tokens[i - 1].value === 'as'))
    ) {
      const nameTok = tokens[i + 1];
      if (!nameTok || nameTok.type !== 'word') continue;
      let j = i + 2;
      // Optional type annotation `: ... =`
      if (tokens[j]?.type === 'punct' && tokens[j].value === ':') {
        let depth = 0;
        while (j < tokens.length && !(depth === 0 && tokens[j].type === 'punct' && tokens[j].value === '=')) {
          if (['(', '[', '{', '<'].includes(tokens[j].value)) depth++;
          else if ([')', ']', '}', '>'].includes(tokens[j].value) && depth > 0) depth--;
          j++;
        }
      }
      if (tokens[j]?.type === 'punct' && tokens[j].value === '=') {
        j++;
        const exprStart = j;
        let depth = 0;
        while (j < tokens.length) {
          const t = tokens[j];
          if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
          else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}')) {
            if (depth === 0) break;
            depth--;
          } else if (depth === 0 && t.type === 'punct' && t.value === ';') {
            break;
          }
          j++;
        }
        constExprs.set(nameTok.value, { tokens: tokens.slice(exprStart, j), line: nameTok.line, filePath });
        i = j;
      }
    }
  }

  const parsed = { ok: true, filePath, imports, consts: constExprs, tokens };
  moduleCache.set(filePath, parsed);
  return parsed;
}

function evalStaticStringExpr(exprTokens, mod, reader, moduleCache, depth = 0) {
  if (depth > 8 || !exprTokens || exprTokens.length === 0) {
    return { ok: false, reason: 'empty or deeply nested expression' };
  }

  // Strip trailing `as const` or `as string`
  let toks = exprTokens;
  while (toks.length >= 2 && toks[toks.length - 2].type === 'word' && toks[toks.length - 2].value === 'as') {
    toks = toks.slice(0, -2);
  }
  // Strip wrapping parentheses
  while (toks.length >= 2 && toks[0].type === 'punct' && toks[0].value === '(' && toks[toks.length - 1].type === 'punct' && toks[toks.length - 1].value === ')') {
    let d = 0;
    let wrapsAll = true;
    for (let i = 0; i < toks.length - 1; i++) {
      if (toks[i].type === 'punct' && toks[i].value === '(') d++;
      else if (toks[i].type === 'punct' && toks[i].value === ')') {
        d--;
        if (d === 0) { wrapsAll = false; break; }
      }
    }
    if (!wrapsAll) break;
    toks = toks.slice(1, -1);
  }

  // Split by top-level `+`
  const plusParts = [];
  let cur = [];
  let pDepth = 0;
  for (const t of toks) {
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) pDepth++;
    else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}') && pDepth > 0) pDepth--;
    else if (pDepth === 0 && t.type === 'punct' && t.value === '+') {
      plusParts.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (plusParts.length > 0) {
    plusParts.push(cur);
    let combined = '';
    let firstSource = null;
    for (const part of plusParts) {
      const res = evalStaticStringExpr(part, mod, reader, moduleCache, depth + 1);
      if (!res.ok) return res;
      if (!firstSource) firstSource = { filePath: res.filePath, line: res.line };
      combined += res.value;
    }
    return { ok: true, value: combined, filePath: firstSource.filePath, line: firstSource.line };
  }

  // String.raw`...`
  if (
    toks.length === 4 &&
    toks[0].type === 'word' && toks[0].value === 'String' &&
    toks[1].type === 'punct' && toks[1].value === '.' &&
    toks[2].type === 'word' && toks[2].value === 'raw' &&
    toks[3].type === 'template'
  ) {
    return { ok: true, value: toks[3].raw, filePath: mod.filePath, line: toks[3].line };
  }

  // String.raw`...${const}...`
  if (
    toks.length === 4 &&
    toks[0].type === 'word' && toks[0].value === 'String' &&
    toks[1].type === 'punct' && toks[1].value === '.' &&
    toks[2].type === 'word' && toks[2].value === 'raw' &&
    toks[3].type === 'template_interp'
  ) {
    let out = '';
    for (const part of toks[3].parts) {
      if (part.kind === 'text') out += part.raw;
      else {
        const sub = evalStaticStringExpr(tokenizeTs(part.text), mod, reader, moduleCache, depth + 1);
        if (!sub.ok) return { ok: false, reason: `dynamic template interpolation \${${part.text.trim()}}` };
        out += sub.value;
      }
    }
    return { ok: true, value: out, filePath: mod.filePath, line: toks[3].line };
  }

  // Single string or template literal
  if (toks.length === 1 && (toks[0].type === 'string' || toks[0].type === 'template')) {
    return { ok: true, value: toks[0].value, filePath: mod.filePath, line: toks[0].line };
  }

  // Interpolated template literal
  if (toks.length === 1 && toks[0].type === 'template_interp') {
    let out = '';
    for (const part of toks[0].parts) {
      if (part.kind === 'text') out += part.cooked;
      else {
        const sub = evalStaticStringExpr(tokenizeTs(part.text), mod, reader, moduleCache, depth + 1);
        if (!sub.ok) return { ok: false, reason: `dynamic template interpolation \${${part.text.trim()}}` };
        out += sub.value;
      }
    }
    return { ok: true, value: out, filePath: mod.filePath, line: toks[0].line };
  }

  // [a, b, ...].join(sep)
  if (toks[0]?.type === 'punct' && toks[0].value === '[') {
    let arrDepth = 0;
    let closeIdx = -1;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].type === 'punct' && toks[i].value === '[') arrDepth++;
      else if (toks[i].type === 'punct' && toks[i].value === ']') {
        arrDepth--;
        if (arrDepth === 0) { closeIdx = i; break; }
      }
    }
    if (
      closeIdx !== -1 &&
      toks[closeIdx + 1]?.type === 'punct' && toks[closeIdx + 1].value === '.' &&
      toks[closeIdx + 2]?.type === 'word' && toks[closeIdx + 2].value === 'join' &&
      toks[closeIdx + 3]?.type === 'punct' && toks[closeIdx + 3].value === '(' &&
      toks[toks.length - 1]?.type === 'punct' && toks[toks.length - 1].value === ')'
    ) {
      const sepToks = toks.slice(closeIdx + 4, toks.length - 1);
      const sepRes = sepToks.length === 0
        ? { ok: true, value: ',' }
        : evalStaticStringExpr(sepToks, mod, reader, moduleCache, depth + 1);
      if (!sepRes.ok) return sepRes;
      const elemLists = splitTopLevelCommaActions(toks.slice(1, closeIdx));
      const vals = [];
      let firstSource = { filePath: mod.filePath, line: toks[0].line };
      for (const el of elemLists) {
        const r = evalStaticStringExpr(el, mod, reader, moduleCache, depth + 1);
        if (!r.ok) return r;
        if (vals.length === 0) firstSource = { filePath: r.filePath, line: r.line };
        vals.push(r.value);
      }
      return { ok: true, value: vals.join(sepRes.value), filePath: firstSource.filePath, line: firstSource.line };
    }
  }

  // Identifier reference (local const or imported export const)
  if (toks.length === 1 && toks[0].type === 'word') {
    const ident = toks[0].value;
    if (mod.consts.has(ident)) {
      return evalStaticStringExpr(mod.consts.get(ident).tokens, mod, reader, moduleCache, depth + 1);
    }
    if (mod.imports.has(ident)) {
      const imp = mod.imports.get(ident);
      const targetMod = parseTsImportsAndConsts(imp.fromPath, reader, moduleCache);
      if (!targetMod.ok) return { ok: false, reason: targetMod.error };
      if (!targetMod.consts.has(imp.importedName)) {
        return { ok: false, reason: `imported symbol ${imp.importedName} not found as static const in ${imp.fromPath}` };
      }
      return evalStaticStringExpr(targetMod.consts.get(imp.importedName).tokens, targetMod, reader, moduleCache, depth + 1);
    }
    return { ok: false, reason: `unresolved identifier ${ident}` };
  }

  return { ok: false, reason: `non-static expression starting with ${toks[0]?.value}` };
}

function parseObjectProperties(objTokens) {
  // objTokens includes leading '{' and trailing '}'
  const props = new Map();
  if (!objTokens.length || objTokens[0].value !== '{') return props;
  const inner = objTokens.slice(1, -1);
  // Split by top-level commas (respecting {}, [], ())
  const entries = [];
  let cur = [];
  let depth = 0;
  for (const t of inner) {
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}') && depth > 0) depth--;
    else if (depth === 0 && t.type === 'punct' && t.value === ',') {
      if (cur.length > 0) entries.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) entries.push(cur);

  for (const entry of entries) {
    const colonIdx = entry.findIndex((t) => t.type === 'punct' && t.value === ':');
    if (colonIdx === -1) {
      // Shorthand property { sql }
      if (entry.length === 1 && entry[0].type === 'word') {
        props.set(entry[0].value, { tokens: [entry[0]], line: entry[0].line });
      }
      continue;
    }
    const keyTok = entry[0];
    if (keyTok && (keyTok.type === 'word' || keyTok.type === 'string')) {
      props.set(keyTok.value, { tokens: entry.slice(colonIdx + 1), line: keyTok.line });
    }
  }
  return props;
}

function extractChannelMigrations(reader) {
  const moduleCache = new Map();
  const mod = parseTsImportsAndConsts(CHANNEL_SCHEMA_PATH, reader, moduleCache);
  if (!mod.ok) {
    return { ok: false, missing: true, error: mod.error, migrations: [], referencedFiles: new Set() };
  }
  const arrConst = mod.consts.get('channelMigrations');
  if (!arrConst) {
    return { ok: false, missing: false, error: 'channelMigrations export not found in channel-schema.ts', migrations: [], referencedFiles: new Set() };
  }
  let toks = arrConst.tokens;
  while (toks.length >= 2 && toks[toks.length - 2].type === 'word' && toks[toks.length - 2].value === 'as') {
    toks = toks.slice(0, -2);
  }
  if (toks[0]?.type !== 'punct' || toks[0].value !== '[') {
    return { ok: false, missing: false, error: 'channelMigrations is not a static array literal', migrations: [], referencedFiles: new Set() };
  }

  // Split top-level array elements
  const inner = toks.slice(1, -1);
  const elements = [];
  let cur = [];
  let depth = 0;
  for (const t of inner) {
    if (t.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{')) depth++;
    else if (t.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}') && depth > 0) depth--;
    else if (depth === 0 && t.type === 'punct' && t.value === ',') {
      if (cur.length > 0) elements.push(cur);
      cur = [];
      continue;
    }
    cur.push(t);
  }
  if (cur.length > 0) elements.push(cur);

  const migrations = [];
  const referencedFiles = new Set();
  for (const [, imp] of mod.imports) referencedFiles.add(imp.fromPath);

  for (let idx = 0; idx < elements.length; idx++) {
    const el = elements[idx];
    const props = parseObjectProperties(el);
    const verProp = props.get('version');
    const sqlProp = props.get('sql');
    const checksumProp = props.get('checksum');
    const entryLine = el[0]?.line ?? arrConst.line;

    let version = null;
    if (verProp && verProp.tokens.length === 1 && verProp.tokens[0].type === 'number') {
      const n = Number(verProp.tokens[0].value.replaceAll('_', ''));
      if (Number.isInteger(n)) version = n;
    }

    const sqlRes = sqlProp
      ? evalStaticStringExpr(sqlProp.tokens, mod, reader, moduleCache)
      : { ok: false, reason: 'missing sql property' };

    if (sqlRes.ok && sqlRes.filePath) referencedFiles.add(sqlRes.filePath);

    // Check checksum expression consistency if statically inspectable
    let checksumCheck = { status: 'unverified' };
    if (checksumProp && sqlRes.ok) {
      const cToks = checksumProp.tokens;
      // Pattern 1: hardcoded hex string
      if (cToks.length === 1 && cToks[0].type === 'string') {
        const actualSha = createHash('sha256').update(sqlRes.value).digest('hex');
        checksumCheck = cToks[0].value.toLowerCase() === actualSha
          ? { status: 'ok' }
          : { status: 'mismatch', reason: `hardcoded checksum ${cToks[0].value} != sha256(sql) ${actualSha}` };
      } else {
        // Pattern 2: createHash('sha256').update(<arg>).digest('hex')
        const updateIdx = cToks.findIndex((t) => t.type === 'word' && t.value === 'update');
        if (updateIdx !== -1 && cToks[updateIdx + 1]?.type === 'punct' && cToks[updateIdx + 1].value === '(') {
          const endIdx = skipBalancedParens(cToks, updateIdx + 1);
          const argToks = cToks.slice(updateIdx + 2, endIdx - 1);
          const argRes = evalStaticStringExpr(argToks, mod, reader, moduleCache);
          if (argRes.ok) {
            checksumCheck = argRes.value === sqlRes.value
              ? { status: 'ok' }
              : { status: 'mismatch', reason: 'checksum createHash().update(...) hashes a different SQL string than entry.sql' };
          }
        }
      }
    }

    migrations.push({
      index: idx,
      version,
      entryLine,
      sqlOk: sqlRes.ok,
      sqlError: sqlRes.ok ? null : sqlRes.reason,
      sql: sqlRes.ok ? sqlRes.value : null,
      sqlFile: sqlRes.ok ? sqlRes.filePath : CHANNEL_SCHEMA_PATH,
      sqlStartLine: sqlRes.ok ? sqlRes.line : entryLine,
      checksum: sqlRes.ok ? createHash('sha256').update(sqlRes.value).digest('hex') : null,
      checksumCheck,
    });
  }

  return { ok: true, missing: false, migrations, referencedFiles };
}

function analyzeChannelRunner(reader) {
  const code = reader.read(CHANNEL_RUNNER_PATH);
  if (code === null) {
    return { exists: false, txMode: 'unknown', lockTimeout: { status: 'unknown', reason: 'channel-migrations.ts not found' } };
  }
  const tokens = tokenizeTs(code);

  // Locate `export async function migrateChannelDatabase(...) { ... }`
  const fnIdx = tokens.findIndex((t) => t.type === 'word' && t.value === 'migrateChannelDatabase');
  if (fnIdx === -1) {
    return { exists: true, txMode: 'unknown', lockTimeout: { status: 'unknown', reason: 'migrateChannelDatabase not found' } };
  }
  // Find opening brace of function body
  let bodyStart = -1;
  let paren = 0;
  for (let i = fnIdx + 1; i < tokens.length; i++) {
    if (tokens[i].type === 'punct' && tokens[i].value === '(') paren++;
    else if (tokens[i].type === 'punct' && tokens[i].value === ')') paren--;
    else if (paren === 0 && tokens[i].type === 'punct' && tokens[i].value === '{') {
      bodyStart = i;
      break;
    }
  }
  if (bodyStart === -1) {
    return { exists: true, txMode: 'unknown', lockTimeout: { status: 'unknown', reason: 'migrateChannelDatabase body not found' } };
  }

  // Extract balanced body of migrateChannelDatabase
  let braceDepth = 0;
  let bodyEnd = tokens.length;
  for (let i = bodyStart; i < tokens.length; i++) {
    if (tokens[i].type === 'punct' && tokens[i].value === '{') braceDepth++;
    else if (tokens[i].type === 'punct' && tokens[i].value === '}') {
      braceDepth--;
      if (braceDepth === 0) { bodyEnd = i; break; }
    }
  }
  const fnTokens = tokens.slice(bodyStart + 1, bodyEnd);

  // Walk fnTokens tracking loop brace stack to see whether runChannelTransaction is inside an outer loop
  const loopStack = []; // tracks whether each open '{' belongs to a loop statement
  let pendingLoop = false;
  let pendingLoopParen = 0;
  let pendingLoopHeadDone = false;
  let runTxInfo = null;

  for (let i = 0; i < fnTokens.length; i++) {
    const t = fnTokens[i];
    if (t.type === 'word' && (t.value === 'for' || t.value === 'while' || t.value === 'do')) {
      pendingLoop = true;
      pendingLoopParen = 0;
      pendingLoopHeadDone = t.value === 'do';
      continue;
    }
    if (pendingLoop) {
      if (!pendingLoopHeadDone) {
        if (t.type === 'punct' && t.value === '(') pendingLoopParen++;
        else if (t.type === 'punct' && t.value === ')') {
          pendingLoopParen--;
          if (pendingLoopParen === 0) pendingLoopHeadDone = true;
        }
        continue;
      }
      if (t.type === 'punct' && t.value === '{') {
        loopStack.push(true);
        pendingLoop = false;
        pendingLoopHeadDone = false;
        continue;
      }
      if (t.type === 'punct' && t.value === ';') {
        pendingLoop = false;
        pendingLoopHeadDone = false;
        continue;
      }
    }
    if (t.type === 'punct' && t.value === '{') {
      loopStack.push(false);
      continue;
    }
    if (t.type === 'punct' && t.value === '}') {
      loopStack.pop();
      continue;
    }

    if (t.type === 'word' && t.value === 'runChannelTransaction' && fnTokens[i + 1]?.type === 'punct' && fnTokens[i + 1].value === '(') {
      const inOuterLoop = loopStack.some(Boolean) || (pendingLoop && pendingLoopHeadDone);
      const callEnd = skipBalancedParens(fnTokens, i + 1);
      const callTokens = fnTokens.slice(i + 2, callEnd - 1);
      // Extract callback body `{ ... }` inside runChannelTransaction(...)
      const cbBraceStart = callTokens.findIndex((ct) => ct.type === 'punct' && ct.value === '{');
      if (cbBraceStart !== -1) {
        let d = 0;
        let cbBraceEnd = callTokens.length;
        for (let k = cbBraceStart; k < callTokens.length; k++) {
          if (callTokens[k].type === 'punct' && callTokens[k].value === '{') d++;
          else if (callTokens[k].type === 'punct' && callTokens[k].value === '}') {
            d--;
            if (d === 0) { cbBraceEnd = k; break; }
          }
        }
        runTxInfo = {
          inOuterLoop,
          line: t.line,
          cbTokens: callTokens.slice(cbBraceStart + 1, cbBraceEnd),
        };
        break;
      }
    }
  }

  if (!runTxInfo) {
    return {
      exists: true,
      txMode: 'unknown',
      lockTimeout: { status: 'unknown', reason: 'runChannelTransaction call not found in migrateChannelDatabase' },
    };
  }

  // Analyze inside runChannelTransaction callback:
  // 1) Find lock_timeout query before migration SQL execution
  // 2) Check whether migration SQL execution (`client.query(sql)` / `client.query(pending.sql)`) is inside an inner loop
  const cb = runTxInfo.cbTokens;
  const innerLoopStack = [];
  let inPendingLoop = false;
  let inPendingParen = 0;
  let lockTimeoutState = { status: 'missing', line: runTxInfo.line, value: null };
  let sqlExecInInnerLoop = null;
  let sqlExecFound = false;

  for (let i = 0; i < cb.length; i++) {
    const t = cb[i];
    if (t.type === 'word' && (t.value === 'for' || t.value === 'while' || t.value === 'do')) {
      inPendingLoop = true;
      inPendingParen = 0;
      continue;
    }
    if (inPendingLoop) {
      if (t.type === 'punct' && t.value === '(') inPendingParen++;
      else if (t.type === 'punct' && t.value === ')') inPendingParen--;
      else if (inPendingParen === 0 && t.type === 'punct' && t.value === '{') {
        innerLoopStack.push(true);
        inPendingLoop = false;
        continue;
      }
    }
    if (t.type === 'punct' && t.value === '{') {
      innerLoopStack.push(false);
      continue;
    }
    if (t.type === 'punct' && t.value === '}') {
      innerLoopStack.pop();
      continue;
    }

    // Match `<client>.query(<arg>)`
    if (
      t.type === 'word' && t.value === 'query' &&
      cb[i - 1]?.type === 'punct' && cb[i - 1].value === '.' &&
      cb[i + 1]?.type === 'punct' && cb[i + 1].value === '('
    ) {
      const endIdx = skipBalancedParens(cb, i + 1);
      const argToks = cb.slice(i + 2, endIdx - 1);
      // Extract first argument (up to top-level comma)
      const firstArg = [];
      let d = 0;
      for (const at of argToks) {
        if (at.type === 'punct' && (at.value === '(' || at.value === '[' || at.value === '{')) d++;
        else if (at.type === 'punct' && (at.value === ')' || at.value === ']' || at.value === '}') && d > 0) d--;
        else if (d === 0 && at.type === 'punct' && at.value === ',') break;
        firstArg.push(at);
      }

      // Check if literal SQL setting lock_timeout
      if (firstArg.length === 1 && (firstArg[0].type === 'string' || firstArg[0].type === 'template')) {
        const sqlText = firstArg[0].value;
        const sqlStmts = splitSqlStatements(tokenizeSql(sqlText, firstArg[0].line));
        for (const s of sqlStmts) {
          const lt = parseSetLockTimeoutStatement(s);
          if (lt && !sqlExecFound) {
            if (lt.kind === 'reset' || lt.value?.kind === 'disabled') {
              lockTimeoutState = { status: 'disabled', line: firstArg[0].line, value: lt.kind === 'reset' ? 'RESET' : lt.value.raw };
            } else if (lt.value?.kind === 'positive') {
              lockTimeoutState = { status: 'positive', line: firstArg[0].line, value: lt.value.raw };
            } else {
              lockTimeoutState = { status: 'unknown', line: firstArg[0].line, reason: `unparsed lock_timeout: ${lt.value?.raw}` };
            }
          }
        }
      } else {
        // Check if this is executing migration SQL: `sql` or `<ident>.sql`
        const isMigrationSqlCall =
          (firstArg.length === 1 && firstArg[0].type === 'word' && /sql/i.test(firstArg[0].value)) ||
          (firstArg.length === 3 &&
            firstArg[0].type === 'word' &&
            firstArg[1].type === 'punct' && firstArg[1].value === '.' &&
            firstArg[2].type === 'word' && firstArg[2].value === 'sql');
        if (isMigrationSqlCall) {
          sqlExecFound = true;
          sqlExecInInnerLoop = innerLoopStack.some(Boolean);
        }
      }
      i = endIdx - 1;
    }
  }

  let txMode = 'unknown';
  if (sqlExecFound) {
    if (sqlExecInInnerLoop && !runTxInfo.inOuterLoop) txMode = 'batch-single-tx';
    else if (!sqlExecInInnerLoop && runTxInfo.inOuterLoop) txMode = 'per-version-tx';
  }

  return {
    exists: true,
    txMode,
    lockTimeout: lockTimeoutState,
    line: runTxInfo.line,
  };
}

// ============================================================================
// Base Schema Indexer (Tables & Functions existing at diffBase)
// ============================================================================

function resolveFunctionMapKeys(map, fn) {
  if (fn.hasParams) return [fn.signature];
  const matches = [];
  for (const key of map.keys()) {
    if (key === fn.fnKey || key.startsWith(`${fn.fnKey}(`)) matches.push(key);
  }
  return matches.length === 1 ? matches : [fn.signature];
}

function indexSqlIntoBaseState(sql, defaultSchema, state) {
  const tokens = tokenizeSql(sql, 1);
  const stmts = splitSqlStatements(tokens);

  const processStmt = (stmt) => {
    if (stmt.length === 0) return;

    if (isWord(stmt[0], 'DO')) {
      let bodyTok = null;
      for (let i = 1; i < stmt.length; i++) {
        if (stmt[i].type === 'dollar_string' || stmt[i].type === 'string') {
          bodyTok = stmt[i];
          break;
        }
      }
      if (bodyTok) {
        for (const inner of extractDoBlockStatements(bodyTok.value, bodyTok.bodyStartLine ?? bodyTok.line)) {
          processStmt(inner);
        }
      }
      return;
    }

    const ct = parseCreateTable(stmt, defaultSchema);
    if (ct && !ct.isTemp) {
      state.tables.add(ct.table);
      return;
    }

    const fn = parseFunctionOrProcedureStmt(stmt, defaultSchema);
    if (fn) {
      if (fn.mode === 'create') {
        const isSecDef = fn.security === 'definer';
        const sp = fn.searchPathSpec ? validateSearchPathSpec(fn.searchPathSpec) : { safe: false };
        state.functions.set(fn.signature, { securityDefiner: isSecDef, safeSearchPath: sp.safe });
      } else if (fn.mode === 'alter') {
        for (const key of resolveFunctionMapKeys(state.functions, fn)) {
          const prev = state.functions.get(key) ?? { securityDefiner: false, safeSearchPath: false };
          const next = { ...prev };
          if (fn.security === 'definer') next.securityDefiner = true;
          else if (fn.security === 'invoker') next.securityDefiner = false;
          if (fn.searchPathSpec) {
            next.safeSearchPath = validateSearchPathSpec(fn.searchPathSpec).safe;
          }
          state.functions.set(key, next);
        }
      }
      return;
    }

    const at = parseAlterTableStatement(stmt, defaultSchema);
    if (at) {
      for (const act of at.actions) {
        if (act.kind === 'add_table_constraint' && act.notValid && act.constraintName) {
          state.notValidConstraints.set(`${at.table}::${act.constraintName}`, {
            table: at.table,
            constraint: act.constraintName,
            source: state.currentSource,
          });
        } else if (act.kind === 'validate_constraint' && act.constraintName) {
          state.notValidConstraints.delete(`${at.table}::${act.constraintName}`);
        } else if (act.kind === 'drop_constraint' && act.constraintName) {
          state.notValidConstraints.delete(`${at.table}::${act.constraintName}`);
        } else if (act.kind === 'rename_constraint' && act.oldName && act.newName) {
          const oldKey = `${at.table}::${act.oldName}`;
          if (state.notValidConstraints.has(oldKey)) {
            const rec = state.notValidConstraints.get(oldKey);
            state.notValidConstraints.delete(oldKey);
            state.notValidConstraints.set(`${at.table}::${act.newName}`, { ...rec, constraint: act.newName });
          }
        }
      }
    }
  };

  for (const s of stmts) processStmt(s);
}

// ============================================================================
// Core Migration SQL Policy Evaluator
// ============================================================================

// 主库只跟踪本次前向迁移创建的持久表。后续事务和后续迁移都可以补齐 RLS。
function registerPrismaTable(ctx, ct, stmt, source) {
  if (ct.isTemp || (ct.ifNotExists && (ctx.baseTables.has(ct.table) || ctx.prismaTables.has(ct.table)))) return;
  const start = ct.nextIdx;
  const hasColumns = isPunct(stmt[start], '(');
  const end = hasColumns ? skipBalancedParens(stmt, start) : start;
  const columns = hasColumns ? splitTopLevelCommaActions(stmt.slice(start + 1, end - 1)) : [];
  const workspace = columns.some((col) => normIdent(col[0]) === 'workspace_id');
  const unknownColumns = !hasColumns || columns.some((col) => isWord(col[0], 'LIKE')) ||
    stmt.slice(end).some((tok) => isWord(tok, 'INHERITS') || isWord(tok, 'AS'));
  ctx.prismaTables.set(ct.table, {
    ...source, workspace, unknownColumns, ifNotExists: ct.ifNotExists,
    enabled: false, forced: false, policies: new Set(),
  });
}

function trackPrismaAlter(ctx, at, conditional) {
  const rec = ctx.prismaTables.get(at.table);
  if (!rec) return;
  for (const action of at.rawActions) {
    const words = action.map((t) => t.upper).join(' ');
    if (words === 'ENABLE ROW LEVEL SECURITY' || words === 'DISABLE ROW LEVEL SECURITY') {
      rec.enabled = isWord(action[0], 'ENABLE');
    } else if (words === 'FORCE ROW LEVEL SECURITY' || words === 'NO FORCE ROW LEVEL SECURITY') {
      rec.forced = isWord(action[0], 'FORCE');
    } else if (isWord(action[0], 'ADD') || isWord(action[0], 'DROP')) {
      const parsed = parseAlterTableAction(action);
      let i = isWord(action[1], 'COLUMN') ? 2 : 1;
      if (isWord(action[i], 'IF') && isWord(action[i + 1], 'EXISTS')) i += 2;
      if (parsed?.kind === 'add_column' && parsed.column === 'workspace_id') rec.workspace = true;
      else if (isWord(action[0], 'DROP') && normIdent(action[i]) === 'workspace_id') rec.workspace = false;
      else continue;
    } else if ((isWord(action[0], 'RENAME') && isWord(action[1], 'TO')) || (isWord(action[0], 'SET') && isWord(action[1], 'SCHEMA'))) {
      const name = normIdent(action[2]);
      const key = isWord(action[0], 'RENAME') ? `${at.schema}.${name}` : `${name}.${at.name}`;
      ctx.prismaTables.delete(at.table);
      ctx.prismaTables.set(key, rec);
      ctx.newlyCreatedTables.delete(at.table);
      ctx.newlyCreatedTables.add(key);
    } else if (isWord(action[0], 'RENAME') && !isWord(action[1], 'CONSTRAINT')) {
      const i = isWord(action[1], 'COLUMN') ? 2 : 1;
      if (normIdent(action[i]) === 'workspace_id') rec.workspace = false;
      if (normIdent(action[i + 2]) === 'workspace_id') rec.workspace = true;
    } else continue;
    if (conditional && !rec.workspace) rec.unknownColumns = true;
    rec.conditional ||= conditional;
  }
}

function trackPrismaDropOrPolicy(ctx, stmt, conditional) {
  const dropping = isWord(stmt[0], 'DROP');
  if (dropping && isWord(stmt[1], 'TABLE')) {
    const start = isWord(stmt[2], 'IF') ? 4 : 2;
    for (const item of splitTopLevelCommaActions(stmt.slice(start))) {
      const key = parseQualifiedName(item, 0, ctx.defaultSchema)?.key;
      const rec = ctx.prismaTables.get(key);
      if (rec && conditional) rec.conditional = true;
      else {
        ctx.prismaTables.delete(key);
        ctx.newlyCreatedTables.delete(key);
      }
    }
  }
  if (!isWord(stmt[1], 'POLICY')) return;
  const i = dropping && isWord(stmt[2], 'IF') ? 4 : 2;
  if (!isWord(stmt[i + 1], 'ON')) return;
  const key = parseQualifiedName(stmt, i + 2, ctx.defaultSchema)?.key;
  const rec = ctx.prismaTables.get(key);
  if (!rec) return;
  const name = normIdent(stmt[i]);
  if (dropping) rec.policies.delete(name);
  else if (isWord(stmt[0], 'CREATE')) rec.policies.add(name);
  else if (isWord(stmt[0], 'ALTER') && isWord(stmt.at(-3), 'RENAME') && rec.policies.delete(name)) {
    rec.policies.add(normIdent(stmt.at(-1)));
  }
  rec.conditional ||= conditional;
}

function checkPrismaTenantTables(ctx) {
  for (const [table, rec] of ctx.prismaTables) {
    if (!rec.workspace && !rec.unknownColumns) continue;
    const protectedTable = rec.enabled && rec.forced && rec.policies.size > 0;
    if (protectedTable && !rec.conditional) continue;
    const uncertain = rec.conditional || rec.ifNotExists || !rec.workspace || (rec.enabled && rec.forced);
    const missing = [!rec.enabled && 'ENABLE', !rec.forced && 'FORCE', !rec.policies.size && 'POLICY'].filter(Boolean);
    const issue = {
      code: uncertain ? 'PRISMA_TENANT_RLS_REVIEW' : 'PRISMA_TENANT_RLS_MISSING',
      scope: ctx.scope, file: rec.file, line: rec.line,
      message: uncertain
        ? `${rec.migrationLabel}: 请复核新表 ${table} 的 workspace_id、RLS 和策略，静态检查不能确认最终隔离状态（${missing.join('/') || '条件或动态 SQL'}）。`
        : `${rec.migrationLabel}: 新表 ${table} 带 workspace_id，缺少 ${missing.join('/')}，请启用并强制 ROW LEVEL SECURITY，核对租户策略。`,
    };
    (uncertain ? ctx.boundaries : ctx.violations).push(issue);
  }
}

function createTxState(txId, initialLockTimeout = null) {
  return {
    txId,
    localLockTimeout: initialLockTimeout, // { kind: 'positive'|'disabled'|'unknown', raw } | null
    addedNotValidInTx: new Map(), // `${table}::${constraint}` -> { file, line, table, constraint, version }
    tableAccessExclusive: new Map(), // table -> { file, line, action, version }
    // Track functions created/altered in this tx to resolve CREATE FUNCTION ... SECURITY DEFINER + ALTER FUNCTION ... SET search_path
    pendingSecDefFunctions: new Map(), // fnKey -> { file, line, signature, reason, code }
    reportedMissingLockTimeoutInTx: false,
  };
}

function flushPendingSecDefFunctions(txState, violations) {
  for (const [, pending] of txState.pendingSecDefFunctions) {
    violations.push({
      code: pending.code,
      scope: pending.scope,
      file: pending.file,
      line: pending.line,
      message: pending.message,
    });
  }
  txState.pendingSecDefFunctions.clear();
}

function createMigrationContext({ scope, defaultSchema, baseTables, baseFunctions, baseNotValidConstraints, runnerTxMode, runnerLockTimeout }) {
  return {
    scope, // 'prisma' | 'channel'
    defaultSchema,
    baseTables, // Set<string>
    baseFunctions, // Map<string, { securityDefiner, safeSearchPath }>
    baseNotValidConstraints, // Map<string, { table, constraint, source }>
    prismaTables: new Map(),
    newlyCreatedTables: new Set(), // tables created in current diff (not present in baseTables when IF NOT EXISTS)
    diffFunctions: new Map(baseFunctions), // updated as new migrations run
    pendingNotValidAcrossDiff: new Map(), // `${table}::${constraint}` -> { file, line, table, constraint, version, validated }
    runnerTxMode, // 'prisma' | 'batch-single-tx' | 'per-version-tx' | 'unknown'
    runnerLockTimeout, // { status: 'positive'|'disabled'|'missing'|'unknown', value }
    violations: [],
    boundaries: [],
    nextTxId: 1,
    sharedBatchTxState: null, // used only when scope === 'channel' && runnerTxMode === 'batch-single-tx'
  };
}

function evaluateMigrationSql(ctx, { file, startLine = 1, sql, migrationLabel, channelVersion = null }) {
  const tokens = tokenizeSql(sql, startLine);
  const topStmts = splitSqlStatements(tokens);
  if (topStmts.length === 0) return;

  const isChannel = ctx.scope === 'channel';
  const isChannelBatchSingleTx = isChannel && ctx.runnerTxMode === 'batch-single-tx';

  let txState;
  if (isChannelBatchSingleTx) {
    if (!ctx.sharedBatchTxState) {
      const initLt = ctx.runnerLockTimeout?.status === 'positive'
        ? { kind: 'positive', raw: ctx.runnerLockTimeout.value }
        : null;
      ctx.sharedBatchTxState = createTxState(ctx.nextTxId++, initLt);
    }
    txState = ctx.sharedBatchTxState;
  } else if (isChannel) {
    const initLt = ctx.runnerLockTimeout?.status === 'positive'
      ? { kind: 'positive', raw: ctx.runnerLockTimeout.value }
      : null;
    txState = createTxState(ctx.nextTxId++, initLt);
  } else {
    txState = createTxState(ctx.nextTxId++, null);
  }

  let sessionLockTimeout = null;
  let sessionLockTimeoutBeforeTx = null;
  let inExplicitTx = false;
  const captureTables = () => structuredClone([ctx.prismaTables, ctx.newlyCreatedTables]);
  let tableSnapshot;
  const savepoints = [];

  // Special case: standalone single-statement CONCURRENTLY / VACUUM in Prisma
  if (!isChannel && topStmts.length === 1) {
    const nonTxKind = isNonTransactionalStatement(topStmts[0]);
    if (nonTxKind) {
      ctx.boundaries.push({
        code: 'CONCURRENT_INDEX_NO_TX_LOCK_TIMEOUT',
        scope: ctx.scope,
        file,
        line: topStmts[0][0].line,
        message: `${migrationLabel}: 独立非事务语句 ${nonTxKind} 无法在同文件内包裹 BEGIN/SET LOCAL lock_timeout（PostgreSQL 限制），已放行；如在高峰期执行请确认外部会话级 lock_timeout。`,
      });
      return;
    }
  }

  const getEffectiveLockTimeout = () => {
    if (txState.localLockTimeout) return txState.localLockTimeout;
    if (sessionLockTimeout) return sessionLockTimeout;
    return null;
  };

  const checkLockTimeoutBeforeLockingStmt = (stmtLine) => {
    // Channel DB gets runner-level lock_timeout; if runner itself lacks lock_timeout, that is reported once on channel-migrations.ts
    if (isChannel) {
      const eff = getEffectiveLockTimeout();
      if (eff && eff.kind === 'disabled') {
        if (!txState.reportedMissingLockTimeoutInTx) {
          txState.reportedMissingLockTimeoutInTx = true;
          ctx.violations.push({
            code: 'LOCK_TIMEOUT_DISABLED',
            scope: ctx.scope,
            file,
            line: stmtLine,
            message: `${migrationLabel}: 在执行锁表语句前禁用了 lock_timeout（${eff.raw}）。`,
          });
        }
      }
      return;
    }

    const eff = getEffectiveLockTimeout();
    if (!eff) {
      if (!txState.reportedMissingLockTimeoutInTx) {
        txState.reportedMissingLockTimeoutInTx = true;
        ctx.violations.push({
          code: 'MISSING_LOCK_TIMEOUT',
          scope: ctx.scope,
          file,
          line: stmtLine,
          message: `${migrationLabel}: 事务或语句块在执行 DDL/写锁语句前未设置正值 lock_timeout（例如 SET LOCAL lock_timeout = '5s'；注意 COMMIT 后 SET LOCAL 会失效，后续事务需重新设置）。`,
        });
      }
    } else if (eff.kind === 'disabled') {
      if (!txState.reportedMissingLockTimeoutInTx) {
        txState.reportedMissingLockTimeoutInTx = true;
        ctx.violations.push({
          code: 'LOCK_TIMEOUT_DISABLED',
          scope: ctx.scope,
          file,
          line: stmtLine,
          message: `${migrationLabel}: 在执行 DDL/写锁语句前禁用了 lock_timeout（${eff.raw}）。`,
        });
      }
    } else if (eff.kind === 'unknown') {
      ctx.boundaries.push({
        code: 'DYNAMIC_LOCK_TIMEOUT_VALUE',
        scope: ctx.scope,
        file,
        line: stmtLine,
        message: `${migrationLabel}: lock_timeout 取值 ${JSON.stringify(eff.raw)} 无法静态解析为正时长，请人工确认。`,
      });
    }
  };

  const handleStatement = (stmt, { insideDoBlock = false, conditional = false } = {}) => {
    if (stmt.length === 0) return;

    // 1. Transaction control
    const txCtrl = classifyTransactionControl(stmt);
    if (txCtrl) {
      if (isChannel && !insideDoBlock) {
        if (txCtrl.kind === 'begin' || txCtrl.kind === 'commit' || txCtrl.kind === 'rollback') {
          ctx.violations.push({
            code: 'CHANNEL_TX_CONTROL_IN_RUNNER',
            scope: ctx.scope,
            file,
            line: txCtrl.line,
            message: `${migrationLabel}: 渠道迁移由 runChannelTransaction 托管事务，禁止在迁移 SQL 顶层使用 ${stmt[0].upper}（会破坏外层事务原子性、提前释放 advisory lock 或清除 SET LOCAL lock_timeout）。`,
          });
        }
        return;
      }

      if (insideDoBlock) {
        if (txCtrl.kind === 'commit' || txCtrl.kind === 'rollback') {
          if (isChannel || inExplicitTx) {
            ctx.violations.push({
              code: 'CHANNEL_TX_CONTROL_IN_RUNNER',
              scope: ctx.scope,
              file,
              line: txCtrl.line,
              message: `${migrationLabel}: 在外层事务内的 DO 块中调用 ${stmt[0].upper} 会导致 PostgreSQL 运行时报错（invalid transaction termination）。`,
            });
          } else {
            ctx.boundaries.push({
              code: 'DO_BLOCK_TX_CONTROL_BOUNDARY',
              scope: ctx.scope,
              file,
              line: txCtrl.line,
              message: `${migrationLabel}: 独立 DO 块内包含 ${stmt[0].upper}，受条件分支影响无法静态确认事务边界。`,
            });
          }
        }
        return;
      }

      // Top-level Prisma transaction control
      if (txCtrl.kind === 'begin') {
        if (!inExplicitTx) {
          flushPendingSecDefFunctions(txState, ctx.violations);
          sessionLockTimeoutBeforeTx = sessionLockTimeout;
          inExplicitTx = true;
          tableSnapshot = captureTables();
          txState = createTxState(ctx.nextTxId++, null);
        }
        return;
      }
      if (txCtrl.kind === 'savepoint' || txCtrl.kind === 'savepoint_rollback') {
        const name = normIdent(stmt.at(-1));
        if (isWord(stmt[0], 'SAVEPOINT')) {
          savepoints.push({ name, tables: captureTables() });
        } else {
          const i = savepoints.findLastIndex((point) => point.name === name);
          if (i >= 0 && txCtrl.kind === 'savepoint_rollback') {
            [ctx.prismaTables, ctx.newlyCreatedTables] = structuredClone(savepoints[i].tables);
            savepoints.length = i + 1;
          } else if (i >= 0) savepoints.length = i;
        }
        return;
      }
      if (txCtrl.kind === 'commit' || txCtrl.kind === 'rollback') {
        savepoints.length = 0;
        flushPendingSecDefFunctions(txState, ctx.violations);
        if (txCtrl.kind === 'rollback') {
          sessionLockTimeout = sessionLockTimeoutBeforeTx;
          if (tableSnapshot) [ctx.prismaTables, ctx.newlyCreatedTables] = tableSnapshot;
        }
        sessionLockTimeoutBeforeTx = sessionLockTimeout;
        inExplicitTx = Boolean(txCtrl.chain);
        tableSnapshot = inExplicitTx ? captureTables() : null;
        txState = createTxState(ctx.nextTxId++, null);
        return;
      }
      return;
    }

    // 2. Non-transactional statements (CONCURRENTLY / VACUUM) inside a transaction or multi-statement batch
    const nonTxKind = isNonTransactionalStatement(stmt);
    if (nonTxKind) {
      if (isChannel || inExplicitTx || topStmts.length > 1 || insideDoBlock) {
        ctx.violations.push({
          code: 'CONCURRENTLY_INSIDE_TRANSACTION',
          scope: ctx.scope,
          file,
          line: stmt[0].line,
          message: `${migrationLabel}: ${nonTxKind} 不能在事务块、多语句 Prisma 迁移或渠道事务运行器中执行（PostgreSQL 运行时必然失败）。`,
        });
      }
      return;
    }

    // 3. SET [LOCAL|SESSION] lock_timeout / RESET / set_config('lock_timeout', ...)
    const ltStmt = parseSetLockTimeoutStatement(stmt);
    if (ltStmt) {
      if (ltStmt.kind === 'reset') {
        sessionLockTimeout = { kind: 'disabled', raw: `RESET ${ltStmt.target}` };
        txState.localLockTimeout = { kind: 'disabled', raw: `RESET ${ltStmt.target}` };
      } else if (ltStmt.isLocal) {
        txState.localLockTimeout = ltStmt.value;
        if (ltStmt.value.kind === 'positive') txState.reportedMissingLockTimeoutInTx = false;
      } else {
        sessionLockTimeout = ltStmt.value;
        if (ltStmt.value.kind === 'positive') txState.reportedMissingLockTimeoutInTx = false;
      }
      return;
    }

    // 4. DO [LANGUAGE ...] $$ ... $$
    if (isWord(stmt[0], 'DO')) {
      let lang = 'plpgsql';
      let bodyTok = null;
      for (let i = 1; i < stmt.length; i++) {
        if (isWord(stmt[i], 'LANGUAGE') && isIdentToken(stmt[i + 1])) {
          lang = normIdent(stmt[i + 1]);
          i++;
        } else if (stmt[i].type === 'dollar_string' || stmt[i].type === 'string') {
          bodyTok = stmt[i];
        }
      }
      if (!bodyTok) return;
      if (lang !== 'plpgsql') {
        ctx.boundaries.push({
          code: 'NON_PLPGSQL_DO_BLOCK',
          scope: ctx.scope,
          file,
          line: stmt[0].line,
          message: `${migrationLabel}: DO LANGUAGE ${lang} 块暂不支持静态 SQL 解析，请人工复核。`,
        });
        return;
      }
      const innerStmts = extractDoBlockStatements(bodyTok.value, bodyTok.bodyStartLine ?? bodyTok.line);
      const branched = conditional || tokenizeSql(bodyTok.value).some((tok) => isWord(tok, 'THEN') || isWord(tok, 'LOOP'));
      for (const inner of innerStmts) {
        handleStatement(inner, { insideDoBlock: true, conditional: branched });
      }
      return;
    }

    // 5. EXECUTE ... inside DO block
    if (insideDoBlock && isWord(stmt[0], 'EXECUTE')) {
      checkLockTimeoutBeforeLockingStmt(stmt[0].line);
      const execInfo = inspectExecuteStatement(stmt, ctx.defaultSchema);
      if (!execInfo) return;
      const templates = !isChannel && execInfo.template ? splitSqlStatements(tokenizeSql(execInfo.template)) : [];
      if (templates.some((sql) => isWord(sql[0], 'TRUNCATE') ||
          (isWord(sql[0], 'CREATE') && (isWord(sql[1], 'TABLE') || (isWord(sql[1], 'UNLOGGED') && isWord(sql[2], 'TABLE')))))) {
        ctx.boundaries.push({
          code: 'DYNAMIC_SQL_EXECUTE_BOUNDARY', scope: ctx.scope, file, line: execInfo.line,
          message: `${migrationLabel}: 动态建表或清空表无法静态确定影响范围，请复核。`,
        });
      }
      for (const sql of templates) {
        const alterRls = isWord(sql[0], 'ALTER') && isWord(sql[1], 'TABLE') && sql.some((t) => isWord(t, 'SECURITY'));
        if (!alterRls && !isWord(sql[1], 'POLICY')) continue;
        const removesProtection = isWord(sql[0], 'DROP') || sql.some((t) => isWord(t, 'DISABLE') || isWord(t, 'NO'));
        for (const rec of ctx.prismaTables.values()) {
          if (removesProtection || !rec.enabled || !rec.forced || !rec.policies.size) rec.conditional = true;
        }
      }
      if (!isChannel && execInfo.kind === 'boundary_dynamic_sql') {
        for (const rec of ctx.prismaTables.values()) rec.conditional = true;
      }
      if (execInfo.kind === 'benign_drop_constraint' && execInfo.table) {
        if (!ctx.newlyCreatedTables.has(execInfo.table)) {
          txState.tableAccessExclusive.set(execInfo.table, {
            file,
            line: execInfo.line,
            action: 'DROP CONSTRAINT (EXECUTE format)',
            version: channelVersion,
          });
        }
      } else if (execInfo.kind === 'static_sql') {
        const subStmts = splitSqlStatements(tokenizeSql(execInfo.sql, execInfo.line));
        for (const sub of subStmts) handleStatement(sub, { insideDoBlock: true, conditional });
      } else if (execInfo.kind === 'boundary_dynamic_sql') {
        ctx.boundaries.push({
          code: 'DYNAMIC_SQL_EXECUTE_BOUNDARY',
          scope: ctx.scope,
          file,
          line: execInfo.line,
          message: `${migrationLabel}: DO 块内的动态 SQL（${execInfo.detail}）无法完全静态判定表名/约束/函数属性，请人工复核。`,
        });
      }
      return;
    }

    // 6. Check lock_timeout before any lock-acquiring statement
    if (isLockAcquiringStatement(stmt)) {
      checkLockTimeoutBeforeLockingStmt(stmt[0].line);
    }

    if (!isChannel) trackPrismaDropOrPolicy(ctx, stmt, conditional);

    // 7. CREATE TABLE
    const ct = parseCreateTable(stmt, ctx.defaultSchema);
    if (ct) {
      if (!isChannel) registerPrismaTable(ctx, ct, stmt, { file, line: ct.line, migrationLabel, conditional });
      if (ct.isTemp || !ct.ifNotExists || !ctx.baseTables.has(ct.table)) {
        ctx.newlyCreatedTables.add(ct.table);
      }
      return;
    }

    // 8. TRUNCATE / LOCK TABLE (track ACCESS EXCLUSIVE lock on existing tables)
    if (isWord(stmt[0], 'TRUNCATE')) {
      const start = isWord(stmt[1], 'TABLE') ? 2 : 1;
      for (const item of splitTopLevelCommaActions(stmt.slice(start))) {
        const i = isWord(item[0], 'ONLY') ? 1 : 0;
        const tbl = parseQualifiedName(item, i, ctx.defaultSchema);
        if (!tbl) continue;
        // 临时表会遮蔽同名表，但显式 public.name 仍会清空存量表。
        const qualifiedExisting = !isChannel && isPunct(item[i + 1], '.') && ctx.baseTables.has(tbl.key) && !ctx.prismaTables.has(tbl.key);
        if (!qualifiedExisting && ctx.newlyCreatedTables.has(tbl.key)) continue;
        txState.tableAccessExclusive.set(tbl.key, { file, line: stmt[0].line, action: 'TRUNCATE', version: channelVersion });
        if (isChannel) continue;
        const uncertain = conditional || !ctx.baseTables.has(tbl.key);
        (uncertain ? ctx.boundaries : ctx.violations).push({
          code: uncertain ? 'PRISMA_TRUNCATE_REVIEW' : 'PRISMA_TRUNCATE_EXISTING_TABLE',
          scope: ctx.scope, file, line: stmt[0].line,
          message: uncertain
            ? `${migrationLabel}: 无法确认 TRUNCATE ${tbl.key} 的执行条件或目标，请复核清空数据的影响。`
            : `${migrationLabel}: TRUNCATE 将清空存量表 ${tbl.key}，请将数据处置与前向结构迁移分开。`,
        });
      }
      return;
    }
    if (isWord(stmt[0], 'LOCK')) {
      const hasAe = stmt.some((t, idx) => isWord(t, 'ACCESS') && isWord(stmt[idx + 1], 'EXCLUSIVE'));
      if (hasAe || !stmt.some((t) => isWord(t, 'IN'))) {
        let i = 1;
        if (isWord(stmt[i], 'TABLE')) i++;
        if (isWord(stmt[i], 'ONLY')) i++;
        const tbl = parseQualifiedName(stmt, i, ctx.defaultSchema);
        if (tbl && !ctx.newlyCreatedTables.has(tbl.key)) {
          txState.tableAccessExclusive.set(tbl.key, { file, line: stmt[0].line, action: 'LOCK TABLE ACCESS EXCLUSIVE', version: channelVersion });
        }
      }
      return;
    }

    // 9. CREATE / ALTER FUNCTION or PROCEDURE (SECURITY DEFINER + fixed search_path)
    const fn = parseFunctionOrProcedureStmt(stmt, ctx.defaultSchema);
    if (fn) {
      if (fn.mode === 'create') {
        const isSecDef = fn.security === 'definer';
        const spCheck = validateSearchPathSpec(fn.searchPathSpec);
        ctx.diffFunctions.set(fn.signature, { securityDefiner: isSecDef, safeSearchPath: spCheck.safe });
        if (isSecDef) {
          if (spCheck.safe) {
            txState.pendingSecDefFunctions.delete(fn.signature);
          } else {
            txState.pendingSecDefFunctions.set(fn.signature, {
              code: fn.searchPathSpec ? 'SECURITY_DEFINER_UNSAFE_SEARCH_PATH' : 'SECURITY_DEFINER_MISSING_SEARCH_PATH',
              scope: ctx.scope,
              file,
              line: fn.line,
              signature: fn.signature,
              message: `${migrationLabel}: SECURITY DEFINER 函数/过程 ${fn.signature} 必须显式固定安全 search_path（如 SET search_path = pg_catalog, public, pg_temp 或 ''）；当前问题：${spCheck.reason}。`,
            });
          }
        } else {
          // CREATE OR REPLACE without SECURITY DEFINER defaults to SECURITY INVOKER in PostgreSQL
          txState.pendingSecDefFunctions.delete(fn.signature);
        }
      } else if (fn.mode === 'alter') {
        const targetKeys = fn.hasParams
          ? [fn.signature]
          : resolveFunctionMapKeys(
              new Map([...ctx.diffFunctions.entries(), ...txState.pendingSecDefFunctions.entries()]),
              fn,
            );
        const sigKey = targetKeys[0];
        const known = ctx.diffFunctions.get(sigKey);
        const nextKnown = known ? { ...known } : null;
        if (fn.security === 'invoker') {
          if (nextKnown) nextKnown.securityDefiner = false;
          else ctx.diffFunctions.set(sigKey, { securityDefiner: false, safeSearchPath: Boolean(fn.searchPathSpec && validateSearchPathSpec(fn.searchPathSpec).safe) });
          txState.pendingSecDefFunctions.delete(sigKey);
        } else if (fn.security === 'definer') {
          if (fn.searchPathSpec) {
            const spCheck = validateSearchPathSpec(fn.searchPathSpec);
            ctx.diffFunctions.set(sigKey, { securityDefiner: true, safeSearchPath: spCheck.safe });
            if (spCheck.safe) {
              txState.pendingSecDefFunctions.delete(sigKey);
            } else {
              txState.pendingSecDefFunctions.set(sigKey, {
                code: 'SECURITY_DEFINER_UNSAFE_SEARCH_PATH',
                scope: ctx.scope,
                file,
                line: fn.line,
                signature: sigKey,
                message: `${migrationLabel}: ALTER FUNCTION/PROCEDURE ${sigKey} SECURITY DEFINER 的 search_path 不安全：${spCheck.reason}。`,
              });
            }
          } else if (known) {
            ctx.diffFunctions.set(sigKey, { securityDefiner: true, safeSearchPath: known.safeSearchPath });
            if (!known.safeSearchPath) {
              txState.pendingSecDefFunctions.set(sigKey, {
                code: 'SECURITY_DEFINER_MISSING_SEARCH_PATH',
                scope: ctx.scope,
                file,
                line: fn.line,
                signature: sigKey,
                message: `${migrationLabel}: ALTER FUNCTION/PROCEDURE ${sigKey} 设为 SECURITY DEFINER，但未在同一事务中设置安全固定 search_path（基线定义亦无安全 search_path）。`,
              });
            }
          } else {
            ctx.boundaries.push({
              code: 'ALTER_FUNCTION_UNKNOWN_BASE_STATE',
              scope: ctx.scope,
              file,
              line: fn.line,
              message: `${migrationLabel}: ALTER FUNCTION/PROCEDURE ${sigKey} SECURITY DEFINER 未同时指定 SET search_path，且基线迁移中未找到该函数定义，请人工确认其 search_path 已固定。`,
            });
          }
        } else if (fn.searchPathSpec) {
          // ALTER FUNCTION ... SET search_path / RESET search_path without changing SECURITY attribute
          const spCheck = validateSearchPathSpec(fn.searchPathSpec);
          if (spCheck.safe) {
            if (nextKnown) {
              nextKnown.safeSearchPath = true;
              ctx.diffFunctions.set(sigKey, nextKnown);
            }
            txState.pendingSecDefFunctions.delete(sigKey);
          } else if (known?.securityDefiner || txState.pendingSecDefFunctions.has(sigKey)) {
            if (nextKnown) {
              nextKnown.safeSearchPath = false;
              ctx.diffFunctions.set(sigKey, nextKnown);
            }
            txState.pendingSecDefFunctions.set(sigKey, {
              code: 'SECURITY_DEFINER_UNSAFE_SEARCH_PATH',
              scope: ctx.scope,
              file,
              line: fn.line,
              signature: sigKey,
              message: `${migrationLabel}: SECURITY DEFINER 函数/过程 ${sigKey} 被修改为不安全的 search_path：${spCheck.reason}。`,
            });
          }
        }
      }
      return;
    }

    // 10. ALTER TABLE (constraints, NOT VALID, VALIDATE CONSTRAINT, ACCESS EXCLUSIVE lock ordering)
    const at = parseAlterTableStatement(stmt, ctx.defaultSchema);
    if (at) {
      if (!isChannel) trackPrismaAlter(ctx, at, conditional);
      const isNewTable = ctx.newlyCreatedTables.has(at.table);

      // PostgreSQL acquires the highest lock level across ALL subcommands of a single ALTER TABLE up front.
      const stmtHasAeAction = at.actions.some((a) => a.acquiresAccessExclusive);
      const stmtHasValidate = at.actions.some((a) => a.kind === 'validate_constraint');
      const aeActionInSameStmt = stmtHasAeAction ? at.actions.find((a) => a.acquiresAccessExclusive) : null;

      for (const act of at.actions) {
        if (act.kind === 'add_table_constraint') {
          if (!isNewTable) {
            if (!act.notValid) {
              ctx.violations.push({
                code: 'EXISTING_TABLE_CONSTRAINT_WITHOUT_NOT_VALID',
                scope: ctx.scope,
                file,
                line: act.line,
                message: `${migrationLabel}: 存量表 ${at.table} 新增 ${act.constraintType} 约束${act.constraintName ? ` "${act.constraintName}"` : ''} 缺少 NOT VALID（会在 ACCESS EXCLUSIVE 锁下全表扫描校验）。`,
              });
            } else {
              const key = `${at.table}::${act.constraintName ?? `<unnamed@${act.line}>`}`;
              const rec = { file, line: act.line, table: at.table, constraint: act.constraintName, version: channelVersion, migrationLabel, validated: false };
              txState.addedNotValidInTx.set(key, rec);
              ctx.pendingNotValidAcrossDiff.set(key, rec);
            }
          }
        } else if (act.kind === 'add_column') {
          if (!isNewTable) {
            for (const ic of act.inlineConstraints) {
              if (!ic.notValid) {
                ctx.violations.push({
                  code: 'EXISTING_TABLE_CONSTRAINT_WITHOUT_NOT_VALID',
                  scope: ctx.scope,
                  file,
                  line: ic.line,
                  message: `${migrationLabel}: 存量表 ${at.table} ADD COLUMN ${ic.column ?? ''} 内联新增 ${ic.constraintType} 约束缺少 NOT VALID（请改为无约束加列 + ADD CONSTRAINT ... NOT VALID，再在独立事务 VALIDATE CONSTRAINT）。`,
                });
              } else {
                const key = `${at.table}::${ic.constraintName ?? `<col:${ic.column}@${ic.line}>`}`;
                const rec = { file, line: ic.line, table: at.table, constraint: ic.constraintName, version: channelVersion, migrationLabel, validated: false };
                txState.addedNotValidInTx.set(key, rec);
                ctx.pendingNotValidAcrossDiff.set(key, rec);
              }
            }
          }
        } else if (act.kind === 'alter_column_set_not_null') {
          if (!isNewTable) {
            ctx.boundaries.push({
              code: 'EXISTING_TABLE_SET_NOT_NULL_BOUNDARY',
              scope: ctx.scope,
              file,
              line: act.line,
              message: `${migrationLabel}: 存量表 ${at.table} 执行 ALTER COLUMN ${act.column ?? ''} SET NOT NULL；PostgreSQL 12+ 仅在表上已有已校验 CHECK (${act.column ?? 'col'} IS NOT NULL) 时免全表扫描，静态检查无法确认存量约束覆盖，请人工复核。`,
            });
          }
        } else if (act.kind === 'validate_constraint') {
          const cName = act.constraintName;
          const key = `${at.table}::${cName}`;
          if (ctx.pendingNotValidAcrossDiff.has(key)) {
            ctx.pendingNotValidAcrossDiff.get(key).validated = true;
          }
          if (!isNewTable) {
            const addedInSameTx = txState.addedNotValidInTx.get(key);
            if (addedInSameTx) {
              const isCrossChannelVersion =
                isChannelBatchSingleTx && addedInSameTx.version !== null && channelVersion !== null && addedInSameTx.version !== channelVersion;
              if (isCrossChannelVersion) {
                ctx.violations.push({
                  code: 'CHANNEL_SINGLE_TX_VALIDATE_ACROSS_VERSIONS',
                  scope: ctx.scope,
                  file,
                  line: act.line,
                  message: `${migrationLabel}: 渠道运行器当前在单个 runChannelTransaction 内连续执行全部待应用版本，v${addedInSameTx.version} 在存量表 ${at.table} 新增 NOT VALID 约束 "${cName}" 后，同批 v${channelVersion} 执行 VALIDATE CONSTRAINT 仍在同一事务内持有 ACCESS EXCLUSIVE 锁。`,
                });
              } else {
                ctx.violations.push({
                  code: 'SAME_TX_VALIDATE_CONSTRAINT',
                  scope: ctx.scope,
                  file,
                  line: act.line,
                  message: `${migrationLabel}: 存量表 ${at.table} 在同一事务内新增 NOT VALID 约束 "${cName}"（${addedInSameTx.file}:${addedInSameTx.line}）后立即 VALIDATE CONSTRAINT，未拆到独立事务（ACCESS EXCLUSIVE 锁在提交前不会释放）。`,
                });
              }
            } else if (txState.tableAccessExclusive.has(at.table) || (stmtHasValidate && aeActionInSameStmt)) {
              const priorAe = txState.tableAccessExclusive.get(at.table);
              const detail = priorAe
                ? `同一事务先前已在 ${priorAe.file}:${priorAe.line} 对 ${at.table} 执行 ${priorAe.action}`
                : `同一 ALTER TABLE 语句同时包含需 ACCESS EXCLUSIVE 锁的子操作`;
              ctx.violations.push({
                code: 'VALIDATE_AFTER_ACCESS_EXCLUSIVE_IN_SAME_TX',
                scope: ctx.scope,
                file,
                line: act.line,
                message: `${migrationLabel}: 存量表 ${at.table} 执行 VALIDATE CONSTRAINT "${cName}" 时已持有 ACCESS EXCLUSIVE 锁（${detail}），破坏了独立事务低锁校验。`,
              });
            } else if (isChannelBatchSingleTx && ctx.baseNotValidConstraints.has(key)) {
              const baseRec = ctx.baseNotValidConstraints.get(key);
              ctx.boundaries.push({
                code: 'CHANNEL_SINGLE_TX_CROSS_RELEASE_VALIDATE',
                scope: ctx.scope,
                file,
                line: act.line,
                message: `${migrationLabel}: 校验基线版本（${baseRec.source}）新增的 NOT VALID 约束 "${cName}"；单事务渠道运行器在逐版本发布时安全，但若环境跨版本跳升连续执行两版仍会落入同一事务。`,
              });
            }
          }
        } else if (act.kind === 'drop_constraint') {
          const key = `${at.table}::${act.constraintName}`;
          txState.addedNotValidInTx.delete(key);
          if (ctx.pendingNotValidAcrossDiff.has(key)) {
            ctx.pendingNotValidAcrossDiff.delete(key);
          }
        } else if (act.kind === 'rename_constraint' && act.oldName && act.newName) {
          const oldKey = `${at.table}::${act.oldName}`;
          const newKey = `${at.table}::${act.newName}`;
          if (txState.addedNotValidInTx.has(oldKey)) {
            const rec = txState.addedNotValidInTx.get(oldKey);
            txState.addedNotValidInTx.delete(oldKey);
            txState.addedNotValidInTx.set(newKey, { ...rec, constraint: act.newName });
          }
          if (ctx.pendingNotValidAcrossDiff.has(oldKey)) {
            const rec = ctx.pendingNotValidAcrossDiff.get(oldKey);
            ctx.pendingNotValidAcrossDiff.delete(oldKey);
            ctx.pendingNotValidAcrossDiff.set(newKey, { ...rec, constraint: act.newName });
          }
        }
      }

      // Record ACCESS EXCLUSIVE lock acquired by this ALTER TABLE statement AFTER checking all actions in this statement
      // (so VALIDATE CONSTRAINT in an earlier statement followed by DROP CONSTRAINT in a later statement is allowed!)
      if (!isNewTable && stmtHasAeAction) {
        const aeAct = at.actions.find((a) => a.acquiresAccessExclusive);
        if (!txState.tableAccessExclusive.has(at.table)) {
          txState.tableAccessExclusive.set(at.table, {
            file,
            line: aeAct.line,
            action: aeAct.kind.toUpperCase(),
            version: channelVersion,
          });
        }
      }
      return;
    }
  };

  for (const stmt of topStmts) {
    handleStatement(stmt, { insideDoBlock: false });
  }

  // End of migration file checks
  if (!isChannel && inExplicitTx) {
    ctx.violations.push({
      code: 'UNCLOSED_TRANSACTION_BLOCK',
      scope: ctx.scope,
      file,
      line: topStmts[topStmts.length - 1][0].line,
      message: `${migrationLabel}: 显式开启了 BEGIN/START TRANSACTION 但文件结束前缺少 COMMIT/ROLLBACK。`,
    });
  }

  if (!isChannelBatchSingleTx) {
    flushPendingSecDefFunctions(txState, ctx.violations);
  }
}

function finalizeMigrationContext(ctx) {
  if (ctx.scope === 'prisma') checkPrismaTenantTables(ctx);
  if (ctx.sharedBatchTxState) {
    flushPendingSecDefFunctions(ctx.sharedBatchTxState, ctx.violations);
  }
  for (const [, rec] of ctx.pendingNotValidAcrossDiff) {
    if (!rec.validated) {
      ctx.boundaries.push({
        code: 'UNVALIDATED_NOT_VALID_CONSTRAINT',
        scope: ctx.scope,
        file: rec.file,
        line: rec.line,
        message: `${rec.migrationLabel}: 存量表 ${rec.table} 新增的 NOT VALID 约束${rec.constraint ? ` "${rec.constraint}"` : ''} 未在本次变更内执行 VALIDATE CONSTRAINT（两阶段回填或单事务渠道分批发布场景允许，请确保后续独立事务完成校验）。`,
      });
    }
  }
}

// ============================================================================
// Main Orchestrator
// ============================================================================

function checkPrismaMigrations(diffEntries, baseReader, targetReader) {
  const violations = [];
  const boundaries = [];
  const checkedMigrations = [];

  const prismaChanges = [];
  for (const [relPath, status] of diffEntries) {
    const m = relPath.match(PRISMA_MIGRATION_SQL_RE);
    if (!m) continue;
    prismaChanges.push({ relPath, name: m[1], status });
  }
  prismaChanges.sort((a, b) => a.name.localeCompare(b.name));

  if (prismaChanges.length === 0) {
    return { checkedMigrations, violations, boundaries };
  }

  const newMigrations = [];
  for (const change of prismaChanges) {
    if (change.status === 'D') {
      violations.push({
        code: 'PRISMA_HISTORY_DELETED',
        scope: 'prisma',
        file: change.relPath,
        line: 1,
        message: `禁止删除或重命名基线已存在的 Prisma 历史迁移：${change.relPath}（已应用迁移记录保存在 _prisma_migrations，删除/重命名会破坏迁移链）。`,
      });
    } else if (change.status !== 'A') {
      violations.push({
        code: 'PRISMA_HISTORY_MODIFIED',
        scope: 'prisma',
        file: change.relPath,
        line: 1,
        message: `禁止修改基线已存在的 Prisma 历史迁移：${change.relPath}（请通过新建前向迁移完成变更，避免 _prisma_migrations 校验和漂移）。`,
      });
    } else {
      newMigrations.push(change);
    }
  }

  if (newMigrations.length === 0) {
    return { checkedMigrations, violations, boundaries };
  }

  // Build base state from all Prisma migrations present in diffBase
  const baseState = { tables: new Set(), functions: new Map(), notValidConstraints: new Map(), currentSource: '' };
  const baseFiles = baseReader.list(PRISMA_MIGRATIONS_PREFIX)
    .filter((p) => PRISMA_MIGRATION_SQL_RE.test(p))
    .sort();
  for (const rel of baseFiles) {
    const sql = baseReader.read(rel);
    if (sql !== null) {
      baseState.currentSource = rel;
      indexSqlIntoBaseState(sql, 'public', baseState);
    }
  }

  const ctx = createMigrationContext({
    scope: 'prisma',
    defaultSchema: 'public',
    baseTables: baseState.tables,
    baseFunctions: baseState.functions,
    baseNotValidConstraints: baseState.notValidConstraints,
    runnerTxMode: 'prisma',
    runnerLockTimeout: null,
  });

  for (const mig of newMigrations) {
    const sql = targetReader.read(mig.relPath);
    if (sql === null) continue;
    checkedMigrations.push(mig.relPath);
    evaluateMigrationSql(ctx, {
      file: mig.relPath,
      startLine: 1,
      sql,
      migrationLabel: `Prisma ${mig.name}`,
    });
  }
  finalizeMigrationContext(ctx);

  violations.push(...ctx.violations);
  boundaries.push(...ctx.boundaries);
  return { checkedMigrations, violations, boundaries };
}

function checkChannelMigrations(diffEntries, baseReader, targetReader) {
  const violations = [];
  const boundaries = [];
  const checkedVersions = [];

  const channelChangedPaths = [...diffEntries.keys()]
    .filter((p) => p.startsWith(`${CHANNEL_PERSISTENCE_PREFIX}/`))
    .sort();

  if (channelChangedPaths.length === 0) {
    return { checkedVersions, runnerInfo: null, violations, boundaries };
  }

  const runnerInfo = analyzeChannelRunner(targetReader);
  const runnerTouched = diffEntries.has(CHANNEL_RUNNER_PATH);

  const baseExtracted = extractChannelMigrations(baseReader);
  const targetExtracted = extractChannelMigrations(targetReader);

  if (!targetExtracted.ok) {
    if (runnerInfo.exists && runnerTouched && (runnerInfo.lockTimeout.status === 'missing' || runnerInfo.lockTimeout.status === 'disabled')) {
      violations.push({
        code: 'CHANNEL_RUNNER_MISSING_LOCK_TIMEOUT',
        scope: 'channel',
        file: CHANNEL_RUNNER_PATH,
        line: runnerInfo.lockTimeout.line ?? 1,
        message: `渠道迁移运行器 migrateChannelDatabase 未在 runChannelTransaction 内执行迁移前设置正值 lock_timeout（当前状态：${runnerInfo.lockTimeout.status}${runnerInfo.lockTimeout.value ? `=${runnerInfo.lockTimeout.value}` : ''}）。`,
      });
    }
    if (targetExtracted.missing && baseExtracted.ok && baseExtracted.migrations.length > 0) {
      violations.push({
        code: 'CHANNEL_HISTORY_DELETED',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: 1,
        message: `基线存在的 ${CHANNEL_SCHEMA_PATH} 已被删除，导致 ${baseExtracted.migrations.length} 个历史渠道迁移丢失。`,
      });
    } else {
      boundaries.push({
        code: 'CHANNEL_SCHEMA_UNPARSEABLE',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: 1,
        message: `无法静态解析 ${CHANNEL_SCHEMA_PATH}（${targetExtracted.error}），请人工复核渠道迁移。`,
      });
    }
    return { checkedVersions, runnerInfo, violations, boundaries };
  }

  const baseByVersion = new Map();
  let maxBaseVersion = 0;
  if (baseExtracted.ok) {
    for (const m of baseExtracted.migrations) {
      if (m.version !== null) {
        baseByVersion.set(m.version, m);
        if (m.version > maxBaseVersion) maxBaseVersion = m.version;
      }
    }
  }

  const targetByVersion = new Map();
  let prevVersion = 0;
  for (const m of targetExtracted.migrations) {
    if (m.version === null || m.version <= 0) {
      violations.push({
        code: 'CHANNEL_VERSION_ORDER_INVALID',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: m.entryLine,
        message: `channelMigrations 第 ${m.index + 1} 项的 version 必须为正整数（当前无法解析或 <= 0）。`,
      });
      continue;
    }
    if (targetByVersion.has(m.version)) {
      violations.push({
        code: 'CHANNEL_VERSION_ORDER_INVALID',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: m.entryLine,
        message: `channelMigrations 存在重复版本号 v${m.version}。`,
      });
      continue;
    }
    if (m.version <= prevVersion) {
      violations.push({
        code: 'CHANNEL_VERSION_ORDER_INVALID',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: m.entryLine,
        message: `channelMigrations 版本号未严格递增：v${m.version} 出现在 v${prevVersion} 之后。`,
      });
    }
    prevVersion = m.version;
    targetByVersion.set(m.version, m);

    if (m.checksumCheck.status === 'mismatch') {
      violations.push({
        code: 'CHANNEL_CHECKSUM_MISMATCH',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: m.entryLine,
        message: `channelMigrations v${m.version} 的 checksum 计算目标与 sql 不一致：${m.checksumCheck.reason}。`,
      });
    }
  }

  // 1. Check immutability of all base channel versions
  for (const [ver, baseMig] of baseByVersion) {
    const curMig = targetByVersion.get(ver);
    if (!curMig) {
      violations.push({
        code: 'CHANNEL_HISTORY_DELETED',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: 1,
        message: `禁止删除基线已存在的渠道历史迁移 v${ver}（原文件 ${baseMig.sqlFile}）。`,
      });
      continue;
    }
    if (curMig.index !== baseMig.index) {
      violations.push({
        code: 'CHANNEL_VERSION_ORDER_INVALID',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: curMig.entryLine,
        message: `禁止重排基线已存在的渠道历史迁移 v${ver}（位置由 #${baseMig.index + 1} 变为 #${curMig.index + 1}）。`,
      });
    }
    if (!curMig.sqlOk) {
      if (curMig.sqlError?.startsWith('File not found:') || (baseMig.sqlFile !== CHANNEL_SCHEMA_PATH && !targetReader.exists(baseMig.sqlFile))) {
        violations.push({
          code: 'CHANNEL_HISTORY_DELETED',
          scope: 'channel',
          file: baseMig.sqlFile,
          line: 1,
          message: `基线已存在的渠道历史迁移 v${ver} 源文件已删除或缺失：${curMig.sqlError}。`,
        });
      } else {
        boundaries.push({
          code: 'CHANNEL_SQL_DYNAMIC_EXPRESSION',
          scope: 'channel',
          file: curMig.sqlFile,
          line: curMig.entryLine,
          message: `渠道迁移 v${ver} 的 SQL 无法静态求值（${curMig.sqlError}），无法校验其与基线校验和是否一致。`,
        });
      }
      continue;
    }
    if (baseMig.sqlOk && curMig.checksum !== baseMig.checksum) {
      violations.push({
        code: 'CHANNEL_HISTORY_MODIFIED',
        scope: 'channel',
        file: curMig.sqlFile,
        line: curMig.sqlStartLine,
        message: `禁止修改基线已存在的渠道历史迁移 v${ver} SQL（sha256 已变化，运行器会抛出 CHANNEL_DATABASE_MIGRATION_CHECKSUM_MISMATCH）。请新增下一个版本号。`,
      });
    }
  }

  // 2. Identify newly added channel versions
  const newVersions = [];
  for (const m of targetExtracted.migrations) {
    if (m.version === null || baseByVersion.has(m.version)) continue;
    if (maxBaseVersion > 0 && m.version <= maxBaseVersion) {
      violations.push({
        code: 'CHANNEL_VERSION_ORDER_INVALID',
        scope: 'channel',
        file: CHANNEL_SCHEMA_PATH,
        line: m.entryLine,
        message: `禁止向基线最大版本 v${maxBaseVersion} 之前插号新增渠道迁移 v${m.version}（运行器对已应用更高版本的环境会抛出 CHANNEL_DATABASE_MIGRATION_CHECKSUM_MISMATCH）。`,
      });
    }
    if (!m.sqlOk) {
      boundaries.push({
        code: 'CHANNEL_SQL_DYNAMIC_EXPRESSION',
        scope: 'channel',
        file: m.sqlFile,
        line: m.entryLine,
        message: `新增渠道迁移 v${m.version} 的 SQL 为动态表达式（${m.sqlError}），无法静态校验 SQL 规则。`,
      });
      continue;
    }
    newVersions.push(m);
  }

  // Validate channel runner invariants when runner itself is modified or new channel versions are added
  if (runnerInfo.exists && (runnerTouched || newVersions.length > 0)) {
    if (runnerInfo.lockTimeout.status === 'missing' || runnerInfo.lockTimeout.status === 'disabled') {
      violations.push({
        code: 'CHANNEL_RUNNER_MISSING_LOCK_TIMEOUT',
        scope: 'channel',
        file: CHANNEL_RUNNER_PATH,
        line: runnerInfo.lockTimeout.line ?? 1,
        message: `渠道迁移运行器 migrateChannelDatabase 未在 runChannelTransaction 内执行迁移前设置正值 lock_timeout（当前状态：${runnerInfo.lockTimeout.status}${runnerInfo.lockTimeout.value ? `=${runnerInfo.lockTimeout.value}` : ''}）。`,
      });
    } else if (runnerInfo.lockTimeout.status === 'unknown' && runnerTouched) {
      boundaries.push({
        code: 'CHANNEL_RUNNER_LOCK_TIMEOUT_UNKNOWN',
        scope: 'channel',
        file: CHANNEL_RUNNER_PATH,
        line: runnerInfo.line ?? 1,
        message: `渠道迁移运行器 ${CHANNEL_RUNNER_PATH} 的 lock_timeout 配置无法静态识别（${runnerInfo.lockTimeout.reason ?? 'unknown'}），请人工复核。`,
      });
    }
    if (runnerInfo.txMode === 'unknown' && (runnerTouched || newVersions.length > 1)) {
      boundaries.push({
        code: 'CHANNEL_RUNNER_TX_MODE_UNKNOWN',
        scope: 'channel',
        file: CHANNEL_RUNNER_PATH,
        line: runnerInfo.line ?? 1,
        message: `无法静态判定渠道迁移运行器 ${CHANNEL_RUNNER_PATH} 是单批单事务还是按版本独立事务，跨版本 NOT VALID/VALIDATE 语义请人工复核。`,
      });
    }
  }

  // Warn if a new *-migration.ts / *-baseline.ts file was added but never registered in channelMigrations
  for (const relPath of channelChangedPaths) {
    if (diffEntries.get(relPath) === 'A' && CHANNEL_MIGRATION_FILE_RE.test(relPath) && !targetExtracted.referencedFiles.has(relPath)) {
      boundaries.push({
        code: 'CHANNEL_UNREGISTERED_MIGRATION_FILE',
        scope: 'channel',
        file: relPath,
        line: 1,
        message: `新增文件 ${relPath} 未在 ${CHANNEL_SCHEMA_PATH} 的 channelMigrations 中登记，本次未作为活跃渠道迁移执行 SQL 检查。`,
      });
    }
  }

  if (newVersions.length === 0) {
    return { checkedVersions, runnerInfo, violations, boundaries };
  }

  // 3. Index base channel schema state (tables, functions, pending NOT VALID constraints)
  const baseState = { tables: new Set(), functions: new Map(), notValidConstraints: new Map(), currentSource: '' };
  if (baseExtracted.ok) {
    for (const m of baseExtracted.migrations) {
      if (m.sqlOk) {
        baseState.currentSource = `channel v${m.version} (${m.sqlFile})`;
        indexSqlIntoBaseState(m.sql, 'public', baseState);
      }
    }
  }

  const ctx = createMigrationContext({
    scope: 'channel',
    defaultSchema: 'public',
    baseTables: baseState.tables,
    baseFunctions: baseState.functions,
    baseNotValidConstraints: baseState.notValidConstraints,
    runnerTxMode: runnerInfo.txMode,
    runnerLockTimeout: runnerInfo.lockTimeout,
  });

  newVersions.sort((a, b) => a.version - b.version);
  for (const m of newVersions) {
    checkedVersions.push({ version: m.version, file: m.sqlFile });
    evaluateMigrationSql(ctx, {
      file: m.sqlFile,
      startLine: m.sqlStartLine,
      sql: m.sql,
      migrationLabel: `Channel v${m.version}`,
      channelVersion: m.version,
    });
  }
  finalizeMigrationContext(ctx);

  violations.push(...ctx.violations);
  boundaries.push(...ctx.boundaries);
  return { checkedVersions, runnerInfo, violations, boundaries };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    console.error('Run with --help for usage.');
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  let repoRoot, baseSha, headSha, diffBase;
  try {
    repoRoot = resolveRepoRoot(opts.repo);
    baseSha = resolveCommit(repoRoot, opts.base, '--base');
    headSha = opts.head ? resolveCommit(repoRoot, opts.head, '--head') : null;
    const headRefForMergeBase = headSha ?? resolveCommit(repoRoot, 'HEAD', 'HEAD');
    const mb = runGit(repoRoot, ['merge-base', baseSha, headRefForMergeBase], { allowFail: true });
    if (!mb || !mb.trim()) {
      throw new UsageError(`No common ancestor between --base ${opts.base} (${baseSha.slice(0, 8)}) and ${opts.head ?? 'HEAD'} (shallow clone or unrelated history)`);
    }
    diffBase = mb.trim();
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(2);
  }

  const baseReader = makeGitTreeReader(repoRoot, diffBase);
  const targetReader = headSha ? makeGitTreeReader(repoRoot, headSha) : makeWorktreeReader(repoRoot);
  const diffEntries = collectDiffEntries(repoRoot, diffBase, headSha);

  const prismaResult = checkPrismaMigrations(diffEntries, baseReader, targetReader);
  const channelResult = checkChannelMigrations(diffEntries, baseReader, targetReader);

  const violations = [...prismaResult.violations, ...channelResult.violations];
  const boundaries = [...prismaResult.boundaries, ...channelResult.boundaries];
  const reviewCodes = new Set([
    'PRISMA_TENANT_RLS_REVIEW', 'PRISMA_TRUNCATE_REVIEW',
    'CHANNEL_RUNNER_LOCK_TIMEOUT_UNKNOWN', 'CHANNEL_RUNNER_TX_MODE_UNKNOWN',
    'CHANNEL_SCHEMA_UNPARSEABLE', 'CHANNEL_SQL_DYNAMIC_EXPRESSION',
    'DO_BLOCK_TX_CONTROL_BOUNDARY', 'DYNAMIC_LOCK_TIMEOUT_VALUE',
    'DYNAMIC_SQL_EXECUTE_BOUNDARY', 'NON_PLPGSQL_DO_BLOCK', 'ALTER_FUNCTION_UNKNOWN_BASE_STATE',
  ]);
  const review = boundaries.filter(item => reviewCodes.has(item.code));
  const pendingReview = Boolean(opts.requireReview && review.length);
  const ok = violations.length === 0 && !pendingReview;

  const report = {
    ok,
    repo: repoRoot,
    base: opts.base,
    baseSha,
    diffBase,
    target: headSha ?? 'WORKTREE',
    checked: {
      prismaMigrations: prismaResult.checkedMigrations,
      channelVersions: channelResult.checkedVersions,
      channelRunner: channelResult.runnerInfo
        ? {
            txMode: channelResult.runnerInfo.txMode,
            lockTimeout: channelResult.runnerInfo.lockTimeout.status,
            lockTimeoutValue: channelResult.runnerInfo.lockTimeout.value ?? null,
          }
        : null,
    },
    violations,
    boundaries,
    pendingReview,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const scopeSummary =
      `prisma=${prismaResult.checkedMigrations.length} new, ` +
      `channel=${channelResult.checkedVersions.length} new` +
      (channelResult.runnerInfo ? ` (runner=${channelResult.runnerInfo.txMode}, lock_timeout=${channelResult.runnerInfo.lockTimeout.status})` : '');
    if (ok) {
      console.log(`Migration policy OK (base=${diffBase.slice(0, 8)}, target=${headSha ? headSha.slice(0, 8) : 'WORKTREE'}; ${scopeSummary}; boundaries=${boundaries.length})`);
    } else {
      console.error(`Migration policy FAILED: ${violations.length} violation(s) (base=${diffBase.slice(0, 8)}, target=${headSha ? headSha.slice(0, 8) : 'WORKTREE'}; ${scopeSummary})`);
      for (const v of violations) {
        console.error(`  [VIOLATION][${v.code}] ${v.file}:${v.line} — ${v.message}`);
      }
    }
    if (boundaries.length > 0) {
      const out = ok ? console.log : console.error;
      out(`Boundaries (${boundaries.length}, inspect unresolved dynamic SQL before release):`);
      for (const b of boundaries) {
        out(`  [BOUNDARY][${b.code}] ${b.file}:${b.line} — ${b.message}`);
      }
    }
  }

  process.exit(violations.length ? 1 : pendingReview ? 3 : 0);
}

main();
