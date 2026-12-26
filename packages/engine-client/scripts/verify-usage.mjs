import ts from 'typescript';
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
const employeeSource = 'apps/server/src/bff/employee-lead-read.ts';
const employeeRoot = '/api/v1/employee-leads';
const employeePaths = [employeeRoot, employeeRoot + '/{leadId}/delivery', employeeRoot + '/{leadId}/contacts'];
const files = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'apps/server/src'], {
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
  if (path === employeeRoot || path.startsWith(employeeRoot + '/') || sources.includes(employeeSource)) {
    check(method === 'GET' && employeePaths.includes(path) && sources.length === 1 && sources[0] === employeeSource,
      '受限读取仅限专用直连 ' + key);
  }
  check(key !== 'GET /api/v1/leads/{leadId}' || !sources.includes('apps/server/src/bff/engine-http.ts'),
    '不得恢复员工借用的宽详情登记');
  if (sources.includes(source)) declared.add(key);
}

const roleMap = JSON.parse(readFileSync(new URL('deploy/engine-role-scopes.json', root), 'utf8'));
for (const [role, grants] of Object.entries(roleMap)) {
  check(Array.isArray(grants) && new Set(grants).size === grants.length, '角色配置重复 ' + role);
  check(role === 'saas-customer-reader' || !grants.includes('customer:scoped:read'), '员工读取授权不独占');
  check(role === 'saas-ops' || !grants.some(s => s.startsWith('ops:')), '运营权限仅限独立角色');
  check(role === 'saas-outcome-writer' || !grants.includes('outreach:outcome:write'), '结果派送授权不独占');
}
check(roleMap['saas-customer-reader']?.length === 1 &&
  roleMap['saas-customer-reader'][0] === 'customer:scoped:read', '缺少独立的员工读取角色');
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
// directUsage cannot follow endpoint(intent) through new URL(path, ...).
// Check the actual helper and fetch together so a stale registration, a
// missing dynamic branch or a switch to another HTTP verb cannot pass.
function employeeDirectUsage() {
  const src = ts.createSourceFile(employeeSource, readFileSync(new URL(employeeSource, root), 'utf8'),
    ts.ScriptTarget.Latest, true);
  check(!src.parseDiagnostics.length, employeeSource + ' 解析失败');
  function one(rootNode, match, label) {
    const found = [];
    function visit(node) {
      if (match(node)) found.push(node);
      ts.forEachChild(node, visit);
    }
    visit(rootNode);
    check(found.length === 1, employeeSource + ' 需要唯一的 ' + label);
    return found[0];
  }
  const endpoint = one(src, n => ts.isFunctionDeclaration(n) && n.name?.text === 'endpoint', 'endpoint');
  const fetch = one(src, n => ts.isCallExpression(n) && n.expression.getText() === 'fetch', 'fetch');
  const block = ts.findAncestor(fetch, ts.isBlock);
  check(block, '请核实员工读取 fetch 所在代码块');
  const init = name => one(block, n => ts.isVariableDeclaration(n) && n.name.getText() === name, name).initializer;
  const path = init('path'), url = init('url');
  check(ts.isCallExpression(path) && path.expression.getText() === 'endpoint' && path.arguments[0]?.getText() === 'intent' &&
    ts.isNewExpression(url) && url.expression.getText() === 'URL' && url.arguments?.[0]?.getText() === 'path' &&
    url.arguments?.[1]?.getText() === 'config.ENGINE_ORIGIN' && fetch.arguments[0]?.getText() === 'url',
    '员工读取必须通过 endpoint(intent) 构造引擎 URL');
  const options = fetch.arguments[1];
  check(options && ts.isObjectLiteralExpression(options) &&
    options.properties.every(p => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && p.name.text !== 'body'),
    '员工读取不允许动态选项或请求体');
  const method = one(options, n => ts.isPropertyAssignment(n) && n.name.text === 'method', 'method').initializer;
  check(ts.isStringLiteralLike(method) && method.text === 'GET', '员工读取只允许 GET');
  function actions(test) {
    check(ts.isBinaryExpression(test), '员工读取路径须按动作选择');
    if (test.operatorToken.kind === ts.SyntaxKind.BarBarToken) return [...actions(test.left), ...actions(test.right)];
    check(test.left.getText() === 'intent.action' && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      ts.isStringLiteralLike(test.right), '员工读取路径需要明确动作');
    return [test.right.text];
  }
  const branches = endpoint.body.statements.filter(n => ts.isIfStatement(n) || ts.isReturnStatement(n));
  check(branches.length === employeePaths.length, '员工读取动态路径缺失或重复');
  return branches.map((branch, i) => {
    const path = employeePaths[i];
    const variants = paths[path].get.responses[200].content['application/json'].schema.oneOf;
    const expected = variants.map(v => v.properties.meta.properties.action.enum[0]);
    if (i < branches.length - 1) {
      check(ts.isIfStatement(branch) && !branch.elseStatement &&
        actions(branch.expression).sort().join() === expected.sort().join(), '员工读取动作与路径不匹配 ' + path);
    } else check(ts.isReturnStatement(branch), '缺少联系人读取分支');
    const expr = one(branch, ts.isReturnStatement, path).expression;
    if (path === employeeRoot) check(expr && ts.isStringLiteralLike(expr) && expr.text === path, '员工读取路径不匹配 ' + path);
    else check(expr && ts.isTemplateExpression(expr) && expr.templateSpans.length === 1 &&
      expr.templateSpans[0].expression.getText() === 'id' &&
      expr.head.text + '{leadId}' + expr.templateSpans[0].literal.text === path, '员工读取动态路径不匹配 ' + path);
    return path;
  });
}
const missing = new Set();
const detected = new Set();
check(files.has(employeeSource), '缺少员工读取直连源码');
for (const path of employeeDirectUsage()) {
  const key = 'GET ' + path;
  check(operations.has(key), '缺少员工读取直连调用登记 ' + key);
  detected.add(employeeSource + ' ' + shape(key));
}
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
