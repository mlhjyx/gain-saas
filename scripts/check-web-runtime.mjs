import { resolveConfig } from 'vite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../apps/web/', import.meta.url));
process.chdir(root);
const cfg = await resolveConfig({ root, logLevel: 'silent' }, 'serve');
for (const service of [cfg.server, cfg.preview]) {
  if (service.host !== '127.0.0.1') throw new Error('Dev and preview must bind to 127.0.0.1');
}
if (process.argv.includes('--release')) {
  const configs = readdirSync('dist').filter(file => /^_app-config-.*\.js$/.test(file));
  if (configs.length !== 1) throw new Error('Expected a single generated web configuration');
  const content = readFileSync('dist/' + configs[0], 'utf8');
  const urls = [...content.matchAll(/["']?VITE_GLOB_API_URL["']?\s*:\s*["']([^"']+)["']/g)];
  if (urls.length !== 1 || urls[0][1] !== '/api') throw new Error('Web release must use the same-origin /api endpoint');
}
console.log('Web binding and requested release checks passed');
