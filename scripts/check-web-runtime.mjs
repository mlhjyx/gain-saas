import { resolveConfig } from 'vite';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const targetIdx = args.indexOf('--target');
const target = targetIdx >= 0 ? args[targetIdx + 1] : 'web';
if (!['web', 'web-next'].includes(target)) {
  throw new Error('Usage: check-web-runtime.mjs [--target web|web-next] [--release]');
}
const root = fileURLToPath(new URL(`../apps/${target}/`, import.meta.url));
process.chdir(root);
const cfg = await resolveConfig({ root, logLevel: 'silent' }, 'serve');
for (const service of [cfg.server, cfg.preview]) {
  if (service.host !== '127.0.0.1') throw new Error('Dev and preview must bind to 127.0.0.1');
}
if (args.includes('--release')) {
  if (target === 'web-next') {
    if (!existsSync('dist/index.html')) throw new Error('Missing apps/web-next/dist/index.html');
    const html = readFileSync('dist/index.html', 'utf8');
    const entries = [...html.matchAll(/src="(\/jse\/index-[\w.-]+-[\w-]{8}\.js)"/g)].map(m => m[1]);
    if (entries.length !== 1) throw new Error(`Expected 1 web-next entry script, found ${entries.length}`);
    for (const dir of ['dist/jse', 'dist/js']) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.js')) continue;
        const js = readFileSync(`${dir}/${file}`, 'utf8');
        if (/https?:\/\/(?:127\.0\.0\.1|localhost):4020\b/.test(js)) {
          throw new Error(`Hardcoded dev backend origin found in ${dir}/${file}`);
        }
      }
    }
    execFileSync(process.execPath, ['scripts/verify-spa-chunks.mjs'], { cwd: root, stdio: 'inherit' });
  } else {
    const configs = readdirSync('dist').filter(file => /^_app-config-.*\.js$/.test(file));
    if (configs.length !== 1) throw new Error('Expected a single generated web configuration');
    const content = readFileSync('dist/' + configs[0], 'utf8');
    const urls = [...content.matchAll(/["']?VITE_GLOB_API_URL["']?\s*:\s*["']([^"']+)["']/g)];
    if (urls.length !== 1 || urls[0][1] !== '/api') throw new Error('Web release must use the same-origin /api endpoint');
  }
}
console.log(`Web (${target}) binding and requested release checks passed`);
