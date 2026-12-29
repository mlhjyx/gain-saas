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
const protectionPath = '/api/v1/discovery-runs/{runId}/employee-protection';
const protectionSource = 'apps/server/src/bff/engine-http.ts';
const employeeSource = 'apps/server/src/bff/employee-lead-read.ts';
const employeeRoot = '/api/v1/employee-leads';
const employeePaths = [
  employeeRoot,
  employeeRoot + '/{leadId}/delivery',
  employeeRoot + '/{leadId}/avatars',
  employeeRoot + '/{leadId}/contacts',
];
const resourceSource = 'apps/server/src/bff/employee-resource-read.ts';
const resourceRoot = '/api/v1/employee-resources';
const resourceRoutes = ['run-summary', 'document', 'content', 'page', 'evidence'];
const resourceOperation = route => (route === 'evidence' ? 'POST ' : 'GET ') +
  resourceRoot + '/{grantId}/' + route + (route === 'page' ? '/{pageNumber}' : '');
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
  if (path.endsWith('/employee-protection')) {
    check(path === protectionPath && ['GET', 'POST'].includes(method) &&
      sources.length === 1 && sources[0] === protectionSource,
    '原单保护仅允许专用服务直连 ' + key);
  }
  if (path === employeeRoot || path.startsWith(employeeRoot + '/') || sources.includes(employeeSource)) {
    check(method === 'GET' && employeePaths.includes(path) && sources.length === 1 && sources[0] === employeeSource,
      '受限读取仅限专用直连 ' + key);
  }
  if (path === resourceRoot || path.startsWith(resourceRoot + '/') || sources.includes(resourceSource)) {
    const route = resourceRoutes.find(route => resourceOperation(route) === key);
    check(route && sources.length === 1 && sources[0] === resourceSource, '单项资料仅限专用直连 ' + key);
    const op = paths[path][method.toLowerCase()];
    const scopes = op['x-required-scopes'];
    check(Array.isArray(scopes) && scopes.length === 1 && scopes[0] === 'resource:scoped:read' &&
      op.operationId === 'EmployeeResourceController_' + (route === 'run-summary' ? 'runSummary' : route) + '_v1',
      '单项资料权限或操作不匹配 ' + key);
  }
  check(key !== 'GET /api/v1/leads/{leadId}' || !sources.includes('apps/server/src/bff/engine-http.ts'),
    '不得恢复员工借用的宽详情登记');
  if (sources.includes(source)) declared.add(key);
}

const roleMap = JSON.parse(readFileSync(new URL('deploy/engine-role-scopes.json', root), 'utf8'));
for (const [role, grants] of Object.entries(roleMap)) {
  check(Array.isArray(grants) && new Set(grants).size === grants.length, '角色配置重复 ' + role);
  check(role === 'saas-discovery-protector' ? grants.length === 1 && grants[0] === 'acquisition:employee-protection'
    : !grants.includes('acquisition:employee-protection'), '原单保护授权不独占');
  check(role === 'saas-customer-reader' || !grants.includes('customer:scoped:read'), '员工读取授权不独占');
  check(role === 'saas-resource-reader' || !grants.includes('resource:scoped:read'), '单项资料授权不独占');
  check(role === 'saas-ops' || !grants.some(s => s.startsWith('ops:')), '运营权限仅限独立角色');
  check(role === 'saas-outcome-writer' || !grants.includes('outreach:outcome:write'), '结果派送授权不独占');
}
check(roleMap['saas-customer-reader']?.length === 1 &&
  roleMap['saas-customer-reader'][0] === 'customer:scoped:read', '缺少独立的员工读取角色');
check(roleMap['saas-resource-reader']?.length === 1 &&
  roleMap['saas-resource-reader'][0] === 'resource:scoped:read', '缺少独立的单项资料读取角色');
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
// directUsage cannot follow either of the dynamic scoped-read helpers.
// Check the actual helper and fetch together before counting any usage.
function directSource(file) {
  const src = ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'),
    ts.ScriptTarget.Latest, true);
  check(!src.parseDiagnostics.length, file + ' 解析失败');
  function one(rootNode, match, label) {
    const found = [];
    function visit(node) {
      if (match(node)) found.push(node);
      ts.forEachChild(node, visit);
    }
    visit(rootNode);
    check(found.length === 1, file + ' 需要唯一的 ' + label);
    return found[0];
  }
  const fetch = one(src, n => ts.isCallExpression(n) && n.expression.getText() === 'fetch', 'fetch');
  const block = ts.findAncestor(fetch, ts.isBlock);
  check(block, '请核实员工读取 fetch 所在代码块');
  const init = name => {
    const decl = one(block, n => ts.isVariableDeclaration(n) && n.name.getText() === name, name);
    check(decl.initializer && (decl.parent.flags & ts.NodeFlags.Const), file + ' 需要明确的常量 ' + name);
    return decl.initializer;
  };
  const path = init('path'), url = init('url');
  check(ts.isNewExpression(url) && url.expression.getText() === 'URL' && url.arguments?.length === 2 &&
    url.arguments[0].getText() === 'path' && url.arguments[1].getText() === 'config.ENGINE_ORIGIN' &&
    fetch.arguments.length === 2 && fetch.arguments[0].getText() === 'url', file + ' 必须通过 path 构造引擎 URL');
  const options = fetch.arguments[1];
  check(ts.isObjectLiteralExpression(options), file + ' 需要明确的 fetch 选项');
  return { src, one, block, path, options };
}
function employeeDirectUsage() {
  const { src, one, path, options } = directSource(employeeSource);
  const endpoint = one(src, n => ts.isFunctionDeclaration(n) && n.name?.text === 'endpoint', 'endpoint');
  check(ts.isCallExpression(path) && path.expression.getText() === 'endpoint' && path.arguments[0]?.getText() === 'intent',
    '员工读取必须通过 endpoint(intent) 构造引擎 URL');
  check(options.properties.every(p => ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && p.name.text !== 'body'),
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
function resourceDirectUsage() {
  const { src, one, block, path, options } = directSource(resourceSource);
  const table = one(src, n => ts.isVariableDeclaration(n) && n.name.getText() === 'endpoints', 'endpoints');
  const init = table.initializer;
  const mapping = init && ts.isAsExpression(init) ? init.expression : init;
  check((table.parent.flags & ts.NodeFlags.Const) && mapping && ts.isObjectLiteralExpression(mapping) &&
    mapping.properties.length === resourceRoutes.length, '单项资料路径表必须为五个静态入口');
  const binding = one(block, n => ts.isVariableDeclaration(n) && ts.isArrayBindingPattern(n.name) &&
    n.name.elements.some(el => el.name?.getText() === 'method'), 'method/template');
  check((binding.parent.flags & ts.NodeFlags.Const) && binding.name.elements.map(e => e.getText()).join() === 'method,template' &&
    binding.initializer?.getText().replace(/\s/g, '') === 'endpoints[route]', '单项资料方法与路径必须取自同一入口');
  function replace(call, key, value) {
    check(ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === 'replace' && call.arguments.length === 2 &&
      ts.isStringLiteralLike(call.arguments[0]) && call.arguments[0].text === key &&
      call.arguments[1].getText().replace(/\s/g, '') === value, '单项资料路径参数不匹配 ' + key);
    return call.expression.expression;
  }
  const grant = replace(path, '{pageNumber}', 'String(pageNumber)');
  check(replace(grant, '{grantId}', 'grant.grantId').getText() === 'template', '必须使用单项资料路径模板');
  // The only dynamic option is the evidence POST body. No spread can override the verb.
  const methods = options.properties.filter(p => p.name?.text === 'method');
  check(methods.length === 1 && ts.isShorthandPropertyAssignment(methods[0]) &&
    options.properties.every(p => p === methods[0] || ts.isSpreadAssignment(p) ||
      (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && p.name.text !== 'body')),
    '单项资料必须使用入口指定的 method');
  const body = one(options, n => ts.isSpreadAssignment(n) && n.parent === options, '证据请求体');
  const expr = ts.skipParentheses(body.expression);
  check(ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
    expr.left.getText() === 'query' && ts.isObjectLiteralExpression(expr.right) && expr.right.properties.length === 1 &&
    expr.right.properties[0].name?.text === 'body' &&
    expr.right.properties[0].initializer?.getText().replace(/\s/g, '') === 'JSON.stringify(query)',
    '单项资料仅允许有查询条件时发送证据请求体');
  one(block, n => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
    n.right.getText() === '!!query' && ts.isParenthesizedExpression(n.left) && ts.isBinaryExpression(n.left.expression) &&
    n.left.expression.left.getText() === 'route' && n.left.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
    ts.isStringLiteralLike(n.left.expression.right) && n.left.expression.right.text === 'evidence', '证据请求体与入口绑定');
  const seen = new Set();
  return mapping.properties.map(p => {
    check(ts.isPropertyAssignment(p) && resourceRoutes.includes(p.name.text) && !seen.has(p.name.text) &&
      ts.isArrayLiteralExpression(p.initializer) && p.initializer.elements.length === 2 &&
      p.initializer.elements.every(ts.isStringLiteralLike), '单项资料入口重复或未明确声明方法与路径');
    seen.add(p.name.text);
    const key = p.initializer.elements.map(e => e.text).join(' ');
    check(key === resourceOperation(p.name.text), '单项资料入口不匹配 ' + p.name.text);
    return key;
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
check(files.has(resourceSource), '缺少单项资料直连源码');
for (const key of resourceDirectUsage()) {
  check(operations.has(key), '缺少单项资料直连调用登记 ' + key);
  detected.add(resourceSource + ' ' + shape(key));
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
for (const method of ['GET', 'POST']) {
  const key = method + ' ' + protectionPath;
  check(operations.has(key) && detected.has(protectionSource + ' ' + shape(key)), '缺少原单保护直连或登记 ' + key);
}
check(!missing.size, '缺少直连调用登记\n' + [...missing].join('\n'));
console.log('Engine usage OK: %d operations, %d BFF targets, %d direct usages', operations.size, routes.size, detected.size);
