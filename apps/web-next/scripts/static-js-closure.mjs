import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import ts from 'typescript';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const entry = join(dist, readFileSync(join(dist, 'index.html'), 'utf8').match(/src="(\/jse\/[^"]+\.js)"/)[1]);
const view = name => {
  const hits = readdirSync(join(dist, 'js')).filter(f => f.startsWith(name + '-') && f.endsWith('.js'));
  if (hits.length !== 1) throw new Error(name + ' expected one output chunk');
  return join(dist, 'js', hits[0]);
};
const modules = new Map();
function visit(path, seen) {
  if (seen.has(path)) return;
  seen.add(path);
  if (!modules.has(path)) {
    const raw = readFileSync(path);
    const sf = ts.createSourceFile(path, raw.toString(), ts.ScriptTarget.Latest);
    const edges = sf.statements.filter(n => ts.isImportDeclaration(n) || ts.isExportDeclaration(n))
      .map(n => n.moduleSpecifier?.text).filter(Boolean);
    modules.set(path, { edges, bytes: raw.length, gzip: gzipSync(raw).length });
  }
  for (const edge of modules.get(path).edges) {
    visit(edge.startsWith('/') ? join(dist, edge) : resolve(dirname(path), edge), seen);
  }
}
for (const [name, roots] of Object.entries({
  Entry: [entry], 'Entry+Login': [entry, view('LoginView')],
  'Entry+Restricted': [entry, view('RestrictedShell'), view('RestrictedProjectsView')],
  OpsShellView: [view('OpsShellView')],
})) {
  const seen = new Set();
  for (const root of roots) visit(root, seen);
  const files = [...seen];
  const sum = key => files.reduce((n, path) => n + modules.get(path)[key], 0);
  console.log(name, JSON.stringify({ files: files.length, bytes: sum('bytes'), gzipBytes: sum('gzip'),
    gzipKiB: +(sum('gzip') / 1024).toFixed(2) }));
  if (process.argv.includes('--files')) console.log(files.map(f => relative(dist, f)).join(' '));
}
