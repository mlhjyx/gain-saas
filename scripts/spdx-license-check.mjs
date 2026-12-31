import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Layer-1 npm/pnpm SPDX metadata scanner (direct + installed transitive packages).
// Note: BSL-1.0 (Boost Software License) is permissive and intentionally NOT matched;
// Business Source License uses BUSL-*. Embedded datasets & model weights (Layers 2-3)
// remain governed by review policy & follow-up manifests.
const DISALLOWED_SPDX_RE = /\b(?:AGPL|GPL|LGPL|ODbL|CC-BY-SA|CC-BY-NC|BUSL|ELv2|SSPL)\b/i;

export function extractLicenseExpr(pkg) {
  if (!pkg || typeof pkg !== 'object') return '';
  const parts = [];
  if (typeof pkg.license === 'string' && pkg.license.trim()) {
    parts.push(pkg.license.trim());
  } else if (pkg.license && typeof pkg.license === 'object' && typeof pkg.license.type === 'string' && pkg.license.type.trim()) {
    parts.push(pkg.license.type.trim());
  }
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    const arr = pkg.licenses
      .map(item => (typeof item === 'string' ? item.trim() : (item?.type || '').trim()))
      .filter(Boolean);
    if (arr.length === 1) parts.push(arr[0]);
    else if (arr.length > 1) parts.push(arr.map(item => `(${item})`).join(' AND '));
  }
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  return parts.map(p => `(${p})`).join(' AND ');
}

function tokenizeSpdx(expr) {
  const tokens = [];
  const re = /\(|\)|\bAND\b|\bOR\b|[^\s()]+/gi;
  let m;
  while ((m = re.exec(expr)) !== null) {
    const raw = m[0];
    const up = raw.toUpperCase();
    if (raw === '(' || raw === ')') tokens.push({ type: raw, val: raw });
    else if (up === 'AND' || up === 'OR') tokens.push({ type: up, val: up });
    else tokens.push({ type: 'ATOM', val: raw });
  }
  return tokens;
}

/**
 * Recursive-descent SPDX boolean evaluator.
 * Precedence: parentheses > AND > OR.
 * Returns true if EVERY permitted satisfaction path requires a disallowed license.
 *   - A AND B is disallowed iff A is disallowed OR B is disallowed.
 *   - A OR B  is disallowed iff A is disallowed AND B is disallowed.
 */
export function isDisallowedSpdx(expr) {
  if (!expr || typeof expr !== 'string' || !expr.trim()) return false;
  const tokens = tokenizeSpdx(expr);
  if (tokens.length === 0) return false;
  let pos = 0;

  function parseOr() {
    let disallowed = parseAnd();
    while (pos < tokens.length && tokens[pos].type === 'OR') {
      pos++;
      const rhs = parseAnd();
      disallowed = disallowed && rhs;
    }
    return disallowed;
  }

  function parseAnd() {
    let disallowed = parsePrimary();
    while (pos < tokens.length && (tokens[pos].type === 'AND' || tokens[pos].type === 'ATOM' || tokens[pos].type === '(')) {
      if (tokens[pos].type === 'AND') pos++;
      const rhs = parsePrimary();
      disallowed = disallowed || rhs;
    }
    return disallowed;
  }

  function parsePrimary() {
    if (pos >= tokens.length) return false;
    const tok = tokens[pos];
    if (tok.type === '(') {
      pos++;
      const inner = parseOr();
      if (pos < tokens.length && tokens[pos].type === ')') pos++;
      return inner;
    }
    if (tok.type === 'ATOM') {
      pos++;
      return DISALLOWED_SPDX_RE.test(tok.val);
    }
    pos++;
    return false;
  }

  return parseOr();
}

export function scanPnpmLicenses(root, waivers = {}, workspacePackageJsons = []) {
  const violations = [];
  // Enforce devOnly/scoped waivers: waived package may ONLY appear in explicitly whitelisted package.json files
  for (const [id, w] of Object.entries(waivers)) {
    if (!w?.devOnly && !w?.allowedPackageJsons) continue;
    const atIdx = id.lastIndexOf('@');
    const pkgName = atIdx > 0 ? id.slice(0, atIdx) : id;
    const allowedSet = new Set(w.allowedPackageJsons || []);
    for (const relPkg of workspacePackageJsons) {
      const full = join(root, relPkg);
      if (!existsSync(full)) continue;
      let doc;
      try { doc = JSON.parse(readFileSync(full, 'utf8')); } catch { continue; }
      const allDeps = { ...(doc.dependencies ?? {}), ...(doc.devDependencies ?? {}), ...(doc.optionalDependencies ?? {}), ...(doc.peerDependencies ?? {}) };
      if (!(pkgName in allDeps)) continue;
      if (!allowedSet.has(relPkg)) {
        violations.push({
          id,
          license: w.license,
          path: relPkg,
          reason: `scoped/dev-only waived package ${pkgName} is forbidden in ${relPkg} (allowed only in: ${[...allowedSet].join(', ') || 'none'})`,
        });
      }
    }
  }

  const pnpmDir = join(root, 'node_modules', '.pnpm');
  if (!existsSync(pnpmDir)) return violations;
  const seen = new Set();
  for (const ent of readdirSync(pnpmDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const nm = join(pnpmDir, ent.name, 'node_modules');
    if (!existsSync(nm)) continue;
    for (const pkgEnt of readdirSync(nm, { withFileTypes: true })) {
      const dirs = pkgEnt.name.startsWith('@')
        ? readdirSync(join(nm, pkgEnt.name), { withFileTypes: true }).map(c => join(nm, pkgEnt.name, c.name))
        : [join(nm, pkgEnt.name)];
      for (const dir of dirs) {
        const pf = join(dir, 'package.json');
        if (!existsSync(pf)) continue;
        let pkg;
        try { pkg = JSON.parse(readFileSync(pf, 'utf8')); } catch { continue; }
        if (!pkg?.name || !pkg?.version) continue;
        const id = `${pkg.name}@${pkg.version}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const expr = extractLicenseExpr(pkg);
        if (!isDisallowedSpdx(expr)) continue;
        const waived = waivers[id];
        if (waived && waived.license === expr) continue;
        violations.push({ id, license: expr, path: pf });
      }
    }
  }
  return violations;
}
