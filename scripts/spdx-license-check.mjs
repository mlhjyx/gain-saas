import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Layer-1 npm/pnpm SPDX metadata scanner (direct + installed transitive packages).
// Note: BSL-1.0 (Boost Software License) is permissive and intentionally NOT matched;
// Business Source License uses BUSL-*. Embedded datasets & model weights (Layers 2-3)
// remain governed by review policy & follow-up manifests.
const DISALLOWED_SPDX_RE = /\b(?:AGPL|GPL|LGPL|ODbL|CC-BY-SA|CC-BY-NC|BUSL|ELv2|SSPL)\b/i;

export function extractLicenseExpr(pkg) {
  if (!pkg || typeof pkg !== 'object') return '';
  if (typeof pkg.license === 'string' && pkg.license.trim()) return pkg.license.trim();
  if (pkg.license && typeof pkg.license === 'object' && typeof pkg.license.type === 'string') {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses) && pkg.licenses.length > 0) {
    return pkg.licenses
      .map(item => (typeof item === 'string' ? item : item?.type || ''))
      .filter(Boolean)
      .join(' AND ');
  }
  return '';
}

export function isDisallowedSpdx(expr) {
  if (!expr || typeof expr !== 'string') return false;
  const cleaned = expr.replace(/[()]/g, ' ').trim();
  if (!cleaned) return false;
  const orBranches = cleaned.split(/\s+OR\s+/i);
  return orBranches.every(branch => DISALLOWED_SPDX_RE.test(branch));
}

export function scanPnpmLicenses(root, waivers = {}) {
  const violations = [];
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
