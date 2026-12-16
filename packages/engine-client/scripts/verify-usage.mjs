import { directUsage } from './direct-usage.mjs';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BFF_ROUTES } from '../../../apps/server/dist/bff/routes.js';

const root = new URL('../../../', import.meta.url);
const read = name => JSON.parse(readFileSync(new URL('../' + name, import.meta.url), 'utf8'));
const { paths } = read('src/openapi.json');
const usage = read('used-operations.json');
const source = 'apps/server/src/bff/routes.ts';
const files = new Set(execFileSync('git', ['ls-files', '-z', '--', 'apps/server/src'], {
  cwd: fileURLToPath(root), encoding: 'utf8',
}).split('\0').filter(Boolean));

function check(ok, message) {
  if (!ok) throw new Error('used-operations.json: ' + message);
}

check(usage.schemaVersion === 1 && Array.isArray(usage.operations), '调用清单格式错误');
const operations = new Set();
const declared = new Set();
for (const { method, path, sources } of usage.operations) {
  const key = method + ' ' + path;
  check(/^(GET|POST|DELETE|PATCH|PUT|HEAD|OPTIONS|TRACE)$/.test(method) &&
    typeof method === 'string' && typeof path === 'string' && Object.hasOwn(paths, path) &&
    Object.hasOwn(paths[path], method.toLowerCase()), '固定合同没有 ' + key);
  check(!operations.has(key), '重复操作 ' + key);
  operations.add(key);
  check(Array.isArray(sources) && sources.length > 0 &&
    sources.length === new Set(sources).size && sources.every(p => files.has(p)),
    '调用来源缺失、重复或不在服务端源码中 ' + key);
  if (sources.includes(source)) declared.add(key);
}

const roleMap = JSON.parse(readFileSync(new URL('deploy/engine-role-scopes.json', root), 'utf8'));
for (const [role, grants] of Object.entries(roleMap)) {
  check(Array.isArray(grants) && new Set(grants).size === grants.length, '角色配置重复 ' + role);
  check(role === 'saas-ops' || !grants.some(s => s.startsWith('ops:')), '运营权限仅限独立角色');
  check(role === 'saas-outcome-writer' || !grants.includes('outreach:outcome:write'), '结果派送授权不独占');
}
check(roleMap['saas-outcome-writer']?.length === 1 &&
  roleMap['saas-outcome-writer'][0] === 'outreach:outcome:write', '缺少独立的结果派送角色');
const routes = new Set();
for (const { method, saasPath, enginePath, access } of BFF_ROUTES) {
  const params = new Set(saasPath.split('/').filter(s => s.startsWith(':')));
  const path = enginePath.replace(/:[A-Za-z]+/g, param => {
    check(params.has(param), '前端路由未提供参数 ' + param + ' ' + enginePath);
    return '{' + param.slice(1) + '}';
  });
  const key = method + ' /api/v1' + path;
  check(declared.has(key), '缺少 ' + key + ' 的来源 ' + source);
  const scopes = paths['/api/v1' + path][method.toLowerCase()]['x-required-scopes'] ?? [];
  check(Array.isArray(scopes) && scopes.every(scope => !scope.startsWith('ops:')),
    '租户透传无法使用平台运营权限 ' + key);
  // BffGuard admits admins on both kinds of routes. EngineHttp signs the actual role.
  for (const role of access === 'member' ? ['saas-member', 'saas-admin'] : ['saas-admin']) {
    const granted = new Set(roleMap[role]);
    // Same implication as the engine's auth/scopes.ts.
    if (granted.has('compliance:manage')) granted.add('outreach:dnc:read');
    for (const scope of scopes) check(granted.has(scope), role + ' 缺少 ' + scope + ' ' + key);
  }
  routes.add(key);
}
for (const key of declared) check(routes.has(key), '透传已移除，请修正来源 ' + key);

const shape = key => key.replace(/\{[^}]*\}/g, '{}');
const byShape = new Map(usage.operations.map(o => [shape(o.method + ' ' + o.path), o]));
const missing = new Set();
const detected = new Set();
for (const file of files) {
  if (!file.endsWith('.ts')) continue;
  directUsage(root, file, (method, path) => {
    const key = method + ' ' + path.split('?')[0];
    detected.add(file + ' ' + key);
    const entry = byShape.get(key);
    if (!entry?.sources.includes(file)) missing.add(key + ' ← ' + file);
  });
}
check(!missing.size, '缺少直连调用登记\n' + [...missing].join('\n'));
console.log('Engine usage OK: %d operations, %d BFF targets, %d direct usages', operations.size, routes.size, detected.size);
