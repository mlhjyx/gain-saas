// Run at the SaaS repo root. Pass --backend <checkout> to compare an explicit
// engine revision. Read declarations as data without importing either app.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const { values: { backend } } = parseArgs({ options: { backend: { type: 'string' } } });
const read = file => readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function checkOpsImports(file, body) {
  const ast = ts.createSourceFile(file, body, ts.ScriptTarget.Latest, true);
  function visit(node) {
    let target;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) target = node.moduleSpecifier;
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) target = node.moduleSpecifier;
    if (ts.isExternalModuleReference(node)) target = node.expression;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) target = node.arguments[0];
    while (target && (ts.isParenthesizedExpression(target) || ts.isAsExpression(target) ||
        ts.isTypeAssertionExpression(target) || ts.isSatisfiesExpression(target) || ts.isNonNullExpression(target))) {
      target = target.expression;
    }
    if (target && ts.isStringLiteralLike(target)) {
      check(!/^pg(?:\/|$)/.test(target.text), file + ' 必须通过 @gain-saas/ops-pg 访问数据库');
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}

const opsRoot = 'apps/server/src/ops';
for (const rel of readdirSync(opsRoot, { recursive: true }).filter(path => path.endsWith('.ts'))) {
  const file = join(opsRoot, rel);
  checkOpsImports(file, read(file));
}

function unique(items, name) {
  check(Array.isArray(items) && items.length && items.every(item => typeof item === 'string' && item),
    name + ': expected nonempty string list');
  const result = new Set(items);
  check(result.size === items.length, name + ': duplicate entry');
  return result;
}

function same(name, left, right) {
  const a = unique(left, name);
  const b = unique(right, name);
  const difference = [...a.difference(b), ...b.difference(a)];
  check(!difference.length, name + ': 两端声明不一致 ' + difference.join(', '));
}

function unwrapExpr(expr) {
  let value = expr;
  while (value) {
    if (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value)) {
      value = value.expression;
      continue;
    }
    if (
      ts.isCallExpression(value) &&
      ts.isPropertyAccessExpression(value.expression) &&
      ts.isIdentifier(value.expression.expression) &&
      value.expression.expression.text === 'Object' &&
      value.expression.name.text === 'freeze' &&
      value.arguments.length === 1
    ) {
      value = value.arguments[0];
      continue;
    }
    break;
  }
  return value;
}

function stringArray(expr, name) {
  let value = unwrapExpr(expr);
  if (value && ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'Set') {
    check(value.arguments?.length === 1, name + ': expected one Set argument');
    value = unwrapExpr(value.arguments[0]);
  }
  check(value && ts.isArrayLiteralExpression(value) && value.elements.every(ts.isStringLiteralLike),
    name + ': expected literal array');
  const items = value.elements.map(item => item.text);
  unique(items, name);
  return items;
}

function parseVariable(file, name) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, false);
  check(!source.parseDiagnostics.length, file + ': parse failed');
  const vars = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations]);
  const matches = vars.filter(entry => ts.isIdentifier(entry.name) && entry.name.text === name);
  check(matches.length === 1, file + ': expected one ' + name);
  return unwrapExpr(matches[0].initializer);
}

function declarations(file) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, false);
  check(!source.parseDiagnostics.length, file + ': parse failed');
  const vars = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations]);
  return name => {
    const matches = vars.filter(entry => ts.isIdentifier(entry.name) && entry.name.text === name);
    check(matches.length === 1, file + ': expected one ' + name);
    return stringArray(matches[0].initializer, name);
  };
}

function stringProp(obj, prop) {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === prop && ts.isStringLiteralLike(p.initializer)) {
      return p.initializer.text;
    }
  }
  return undefined;
}

function readEngineControllerScopes(file) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, false);
  check(!source.parseDiagnostics.length, file + ': parse failed');
  const routes = new Map();
  const HTTP_DECORATORS = new Set(['Get', 'Post', 'Patch', 'Put', 'Delete']);
  function decoratorCall(node, name) {
    const decs = ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
    for (const d of decs) {
      if (ts.isCallExpression(d.expression) && ts.isIdentifier(d.expression.expression) && d.expression.expression.text === name) {
        return d.expression;
      }
    }
    return null;
  }
  for (const stmt of source.statements) {
    if (!ts.isClassDeclaration(stmt)) continue;
    const ctrlCall = decoratorCall(stmt, 'Controller');
    if (!ctrlCall) continue;
    const prefix = ctrlCall.arguments[0] && ts.isStringLiteralLike(ctrlCall.arguments[0])
      ? ctrlCall.arguments[0].text.replace(/^\/+|\/+$/g, '')
      : '';
    const classScopesCall = decoratorCall(stmt, 'RequireScopes');
    const classScopes = classScopesCall
      ? classScopesCall.arguments.filter(ts.isStringLiteralLike).map(a => a.text)
      : [];
    for (const member of stmt.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      const decs = ts.canHaveDecorators(member) ? ts.getDecorators(member) ?? [] : [];
      let method;
      let subPath = '';
      let methodScopes = null;
      for (const d of decs) {
        if (!ts.isCallExpression(d.expression) || !ts.isIdentifier(d.expression.expression)) continue;
        const decName = d.expression.expression.text;
        if (HTTP_DECORATORS.has(decName)) {
          method = decName.toUpperCase();
          subPath = d.expression.arguments[0] && ts.isStringLiteralLike(d.expression.arguments[0])
            ? d.expression.arguments[0].text.replace(/^\/+|\/+$/g, '')
            : '';
        } else if (decName === 'RequireScopes') {
          methodScopes = d.expression.arguments.filter(ts.isStringLiteralLike).map(a => a.text);
        }
      }
      if (!method) continue;
      const fullPath = [prefix, subPath].filter(Boolean).join('/');
      routes.set(`${method} ${fullPath}`, methodScopes ?? classScopes);
    }
  }
  return routes;
}

// Compare against the format-1 constraint actually installed by the migration.
// Future independent payload formats must not silently change the format-1 reader.
const ddl = read('apps/server/prisma/migrations/20261206130000_event_quarantine_replay/migration.sql')
  .split('ADD CONSTRAINT "event_inbox_payload_format_check"')[1]?.split(';')[0];
function sqlValues(pattern) {
  const raw = ddl?.match(pattern)?.[1];
  check(raw, 'event_inbox_payload_format_check: 无法读取约束列表');
  return raw.split(',').map(item => {
    const match = item.trim().match(/^'([a-zA-Z0-9_]+)'$/);
    check(match, 'event_inbox_payload_format_check: 期望 SQL 字符串');
    return match[1];
  });
}

const service = 'apps/server/src/service';
const projection = declarations(join(service, 'event-projection-input.ts'));
const terminal = projection('TERMINAL_STATUSES');
same('TERMINAL_STATUSES', terminal, sqlValues(/->>\s*'status'\s+IN\s*\(([^)]+)\)/i));
same('PLACEHOLDER_REASONS', projection('PLACEHOLDER_REASONS'), sqlValues(/->>\s*'reason'\s+IN\s*\(([^)]+)\)/i));
same('PLACEHOLDER_KEYS', projection('PLACEHOLDER_KEYS'), sqlValues(/-\s*ARRAY\[([^\]]+)\]/i));

const events = declarations('apps/server/scripts/recovery/cursor.cjs')('integrationEvents');
const replay = declarations(join(service, 'event-replay.ts'))('REPLAYABLE_EVENT_TYPES');
for (const event of replay) {
  check(events.includes(event), 'REPLAYABLE_EVENT_TYPES: 恢复脚本未登记 ' + event);
}

if (backend !== undefined) {
  check(backend.trim(), '--backend 需要指定引擎工作树');
  const engine = declarations(join(backend, 'apps/api/src/relay/event-registry.ts'));
  same('INTEGRATION_EVENTS', events, engine('INTEGRATION_EVENTS'));
  const completion = json(join(backend, 'packages/contracts/events/payloads/discovery-run-completed.v1.schema.json'));
  same('TERMINAL_STATUSES', terminal, completion.properties.status.enum);

  // The refresh parser rejects extra keys, including on each nested contact.
  const refresh = declarations(join(service, 'qualified-contact-refresh.ts'));
  const payloads = join(backend, 'packages/contracts/events/payloads');
  const schema = json(join(payloads, 'lead-qualified-contacts-refreshed.v1.schema.json'));
  const delivery = json(join(payloads, 'lead-qualified.v2.schema.json'));
  same('ContactRefresh relay', refresh('refreshKeys'), engine('refreshKeys'));
  same('ContactRefresh fields', refresh('refreshKeys'), Object.keys(schema.properties));
  same('ContactRefresh required', schema.required,
    ['lead_id', 'qualification_event_id', 'canonical_company_id', 'revision', 'contact_refs']);
  check(schema.type === 'object' && schema.additionalProperties === false, 'ContactRefresh 必须限制顶层字段');
  check(schema.properties.contact_refs.$ref === 'lead-qualified.v2.schema.json#/properties/contact_refs',
    'ContactRefresh contact_refs 引用变化，请复核联系人解析');
  const refs = delivery.properties.contact_refs;
  check(refs.type === 'array' && refs.items?.type === 'object' && refs.items.additionalProperties === false,
    'ContactRefresh 必须限制联系人字段');
  const contactKeys = refresh('contactKeys');
  same('ContactRefresh contact fields', contactKeys, Object.keys(refs.items.properties));
  same('ContactRefresh contact required', contactKeys, refs.items.required);
}

const pin = json('packages/engine-client/engine-contract.lock.json');
check(typeof pin.pinnedFrom === 'string' && /(?:^|[@\s])(?:sha256:)?(?:[0-9a-f]{40}|[0-9a-f]{64})(?=$|\s)/i.test(pin.pinnedFrom),
  'pinnedFrom 缺少完整源码提交或镜像摘要');
const at = Date.parse(pin.pinnedAt);
check(typeof pin.pinnedAt === 'string' && Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === pin.pinnedAt,
  'pinnedAt 需要有效的 YYYY-MM-DD 日期');

// ── 卖家资料与企业档案权限合同（Decision D / 4956）：对齐 WorkspaceContext、BFF 守卫、角色映射与产品说明 ──
const contextFile = 'apps/server/src/shared/workspace-actions.ts';
for (const file of ['apps/server/src/tenant/workspace-context.controller.ts', 'apps/server/src/admin/support.rules.ts']) {
  const consumer = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, false);
  const imports = consumer.statements.filter(ts.isImportDeclaration).filter(node =>
    ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === '../shared/workspace-actions.js');
  const bindings = imports[0]?.importClause?.namedBindings;
  check(!consumer.parseDiagnostics.length && bindings && ts.isNamedImports(bindings) &&
    bindings.elements.some(e => !e.isTypeOnly && !e.propertyName && e.name.text === 'allowedActionsForRole'),
    file + ': 必须复用工作空间岗位动作');
}
const sellerMemberActions = unique(
  stringArray(parseVariable(contextFile, 'SELLER_MEMBER_ACTIONS'), 'SELLER_MEMBER_ACTIONS'),
  'SELLER_MEMBER_ACTIONS',
);
const sellerAdminActions = unique(
  stringArray(parseVariable(contextFile, 'SELLER_ADMIN_ACTIONS'), 'SELLER_ADMIN_ACTIONS'),
  'SELLER_ADMIN_ACTIONS',
);
const allowedActionsObj = parseVariable(contextFile, 'ALLOWED_ACTIONS');
check(allowedActionsObj && ts.isObjectLiteralExpression(allowedActionsObj), 'ALLOWED_ACTIONS: expected object literal');
function roleActions(role) {
  for (const p of allowedActionsObj.properties) {
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === role) {
      return unique(stringArray(p.initializer, `ALLOWED_ACTIONS.${role}`), `ALLOWED_ACTIONS.${role}`);
    }
  }
  throw new Error(`ALLOWED_ACTIONS 缺少角色 ${role}`);
}
const adminAllowedActions = roleActions('admin');
const memberAllowedActions = roleActions('member');
for (const action of sellerMemberActions) {
  check(!sellerAdminActions.has(action), `卖家成员动作与管理员动作重叠: ${action}`);
  check(memberAllowedActions.has(action), `ALLOWED_ACTIONS.member 缺少卖家成员动作: ${action}`);
  check(adminAllowedActions.has(action), `ALLOWED_ACTIONS.admin 缺少卖家成员动作: ${action}`);
}
for (const action of sellerAdminActions) {
  check(adminAllowedActions.has(action), `ALLOWED_ACTIONS.admin 缺少卖家管理员动作: ${action}`);
  check(!memberAllowedActions.has(action), `ALLOWED_ACTIONS.member 不得包含管理员动作: ${action}`);
}

const bffRoutesExpr = parseVariable('apps/server/src/bff/routes.ts', 'BFF_ROUTES');
check(bffRoutesExpr && ts.isArrayLiteralExpression(bffRoutesExpr), 'BFF_ROUTES: expected array literal');
const bffRouteEntries = bffRoutesExpr.elements.map((el) => {
  check(ts.isObjectLiteralExpression(el), 'BFF_ROUTES element must be object literal');
  return {
    method: stringProp(el, 'method'),
    saasPath: stringProp(el, 'saasPath'),
    enginePath: stringProp(el, 'enginePath'),
    access: stringProp(el, 'access'),
    workspaceAction: stringProp(el, 'workspaceAction'),
  };
});
const routeMap = new Map();
for (const r of bffRouteEntries) {
  check(r.method && r.saasPath && r.enginePath?.startsWith('/'),
    `BFF_ROUTES 路由声明不完整: ${JSON.stringify(r)}`);
  check(r.access === 'admin' || r.access === 'member',
    `BFF_ROUTES ${r.method} ${r.saasPath} 缺少有效 access 声明: ${r.access}`);
  const sig = `${r.method} ${r.saasPath}`;
  check(!routeMap.has(sig), `BFF_ROUTES 存在重复路由声明: ${sig}`);
  routeMap.set(sig, r);
}
const isSellerGovernedRoute = (r) =>
  (r.method === 'GET' && r.saasPath === 'companies/:companyId/profile-suggestions') ||
  (r.method !== 'GET' &&
    /^(?:companies(?:\/|$)|seller-documents\/|claims\/|conflicts\/)/.test(r.saasPath ?? '') &&
    !r.saasPath.includes('/market-candidate-') &&
    r.saasPath !== 'companies/:companyId/icps');

const governedSellerRoutes = bffRouteEntries.filter(isSellerGovernedRoute);
check(governedSellerRoutes.length >= 26, `卖家治理路由数量异常: ${governedSellerRoutes.length}`);
for (const r of governedSellerRoutes) {
  const sig = `${r.method} ${r.saasPath}`;
  check(r.workspaceAction, `BFF_ROUTES ${sig} 必须声明 workspaceAction`);
  if (r.access === 'member') {
    check(sellerMemberActions.has(r.workspaceAction), `BFF_ROUTES ${sig} 成员路由不得绑定非成员动作 ${r.workspaceAction}`);
    check(memberAllowedActions.has(r.workspaceAction), `ALLOWED_ACTIONS.member 未声明 ${r.workspaceAction}`);
  } else {
    check(r.access === 'admin', `BFF_ROUTES ${sig} 未知 access=${r.access}`);
    check(sellerAdminActions.has(r.workspaceAction), `BFF_ROUTES ${sig} 管理员路由必须绑定管理员动作 ${r.workspaceAction}`);
    check(!memberAllowedActions.has(r.workspaceAction), `ALLOWED_ACTIONS.member 不得泄露管理员动作 ${r.workspaceAction}`);
  }
}

const REQUIRED_SELLER_ROUTE_CONTRACTS = [
  ['POST companies', 'admin', 'company.manage'],
  ['PATCH companies/:companyId', 'admin', 'company.manage'],
  ['DELETE companies/:companyId', 'admin', 'company.manage'],
  ['POST companies/:companyId/confirm', 'admin', 'company.manage'],
  ['POST companies/:companyId/understanding/retry', 'admin', 'company.manage'],
  ['GET companies/:companyId/profile-suggestions', 'admin', 'company.manage'],
  ['POST companies/:companyId/profile-suggestions/:suggestionId/approve', 'admin', 'company.manage'],
  ['POST companies/:companyId/profile-suggestions/:suggestionId/reject', 'admin', 'company.manage'],
  ['POST seller-documents/:documentId/retry', 'admin', 'company.materials.manage'],
  ['DELETE seller-documents/:documentId', 'admin', 'company.materials.manage'],
  ['POST claims/:claimId/approve', 'admin', 'company.claims.review'],
  ['POST claims/:claimId/reject', 'admin', 'company.claims.review'],
  ['POST claims/:claimId/revoke', 'admin', 'company.claims.review'],
  ['POST conflicts/:conflictId/resolve', 'admin', 'company.claims.review'],
  ['POST companies/:companyId/seller-documents/presign', 'member', 'company.materials.upload'],
  ['PUT companies/:companyId/seller-documents/:documentId/content', 'member', 'company.materials.upload'],
  ['POST companies/:companyId/seller-documents/:documentId/multipart/init', 'member', 'company.materials.upload'],
  ['PUT companies/:companyId/seller-documents/:documentId/parts/:partNumber', 'member', 'company.materials.upload'],
  ['POST companies/:companyId/seller-documents/:documentId/multipart/complete', 'member', 'company.materials.upload'],
  ['POST companies/:companyId/seller-documents/:documentId/commit', 'member', 'company.materials.upload'],
  ['POST companies/:companyId/seller-documents/:documentId/claim-previews', 'member', 'company.claims.draft'],
  ['POST companies/:companyId/seller-documents/:documentId/claim-drafts', 'member', 'company.claims.draft'],
  ['POST companies/:companyId/claims', 'member', 'company.claims.draft'],
  ['POST companies/:companyId/understanding/recompute', 'member', 'company.claims.draft'],
  ['POST companies/:companyId/profile-suggestions', 'member', 'company.suggest'],
  ['POST companies/:companyId/website-candidates', 'member', 'company.suggest'],
];
for (const [sig, expectedAccess, expectedAction] of REQUIRED_SELLER_ROUTE_CONTRACTS) {
  const entry = routeMap.get(sig);
  check(entry, `BFF_ROUTES 缺少必要卖家路由: ${sig}`);
  check(entry.access === expectedAccess, `BFF_ROUTES ${sig} 权限漂移: expected ${expectedAccess}, got ${entry.access}`);
  check(entry.workspaceAction === expectedAction, `BFF_ROUTES ${sig} 动作漂移: expected ${expectedAction}, got ${entry.workspaceAction}`);
}

const roleScopes = json('deploy/engine-role-scopes.json');
const adminScopes = unique(roleScopes['saas-admin'], 'deploy/engine-role-scopes.json saas-admin');
const memberScopes = unique(roleScopes['saas-member'], 'deploy/engine-role-scopes.json saas-member');
const opsScopes = unique(roleScopes['saas-ops'], 'deploy/engine-role-scopes.json saas-ops');
check(adminScopes.has('profile:write:formal') && adminScopes.has('claims:review:formal'),
  'saas-admin 必须包含 profile:write:formal 与 claims:review:formal');
check(!memberScopes.has('profile:write:formal') && !memberScopes.has('claims:review:formal'),
  'saas-member 不得包含 profile:write:formal 或 claims:review:formal');
for (const scope of ['acquisition:read', 'acquisition:write', 'acquisition:review']) {
  check(memberScopes.has(scope), `saas-member 缺少上传/草稿/提议所需 scope: ${scope}`);
}
check(opsScopes.has('ops:read') && opsScopes.has('ops:write'),
  'saas-ops 必须包含 ops:read 与 ops:write');
for (const forbiddenOps of ['personal-data:read', 'acquisition:write', 'profile:write:formal', 'claims:review:formal']) {
  check(!opsScopes.has(forbiddenOps), `saas-ops 不得混入租户或个人数据 scope: ${forbiddenOps}`);
}
for (const [roleName, set] of [['saas-admin', adminScopes], ['saas-member', memberScopes]]) {
  for (const forbidden of ['ops:read', 'ops:write', 'personal-data:read']) {
    check(!set.has(forbidden), `${roleName} 不得持有运营或原始个人数据 scope: ${forbidden}`);
  }
}
for (const [roleName, list] of Object.entries(roleScopes)) {
  if (roleName !== 'saas-event-consumer') {
    check(!list.includes('personal-data:read'), `${roleName} 不得配置 personal-data:read（仅允许 saas-event-consumer）`);
  }
}

const productMd = read('apps/web/PRODUCT.md');
check(!productMd.includes('待专项裁决'), 'apps/web/PRODUCT.md 仍残留过时的「待专项裁决」口径');

if (backend !== undefined) {
  const engineScopesExpr = parseVariable(join(backend, 'apps/api/src/auth/scopes.ts'), 'GENERAL_AUTHORIZATION_SCOPES');
  check(engineScopesExpr && ts.isArrayLiteralExpression(engineScopesExpr),
    'GENERAL_AUTHORIZATION_SCOPES: expected array literal');
  const engineScopes = unique(
    engineScopesExpr.elements.filter(ts.isStringLiteralLike).map(item => item.text),
    'GENERAL_AUTHORIZATION_SCOPES',
  );
  check(engineScopes.has('profile:write:formal') && engineScopes.has('claims:review:formal'),
    '引擎 scopes.ts 缺少 profile:write:formal 或 claims:review:formal');
  const engineControllerRoutes = new Map();
  for (const rel of [
    'apps/api/src/company/company.controller.ts',
    'apps/api/src/company/company-profile-suggestions.controller.ts',
    'apps/api/src/claim/claim.controller.ts',
    'apps/api/src/seller-knowledge/seller-documents.controller.ts',
    'apps/api/src/seller-knowledge/seller-document-claims.controller.ts',
  ]) {
    for (const [k, v] of readEngineControllerScopes(join(backend, rel))) {
      engineControllerRoutes.set(k, v);
    }
  }
  const ENGINE_ADMIN_SCOPES = [
    ['POST companies', 'profile:write:formal'],
    ['PATCH companies/:companyId', 'profile:write:formal'],
    ['DELETE companies/:companyId', 'profile:write:formal'],
    ['POST companies/:companyId/confirm', 'profile:write:formal'],
    ['POST companies/:companyId/onboarding-facts', 'profile:write:formal'],
    ['POST companies/:companyId/understanding/retry', 'profile:write:formal'],
    ['GET companies/:companyId/profile-suggestions', 'profile:write:formal'],
    ['POST companies/:companyId/profile-suggestions/:suggestionId/approve', 'profile:write:formal'],
    ['POST companies/:companyId/profile-suggestions/:suggestionId/reject', 'profile:write:formal'],
    ['POST claims/:claimId/approve', 'claims:review:formal'],
    ['POST claims/:claimId/reject', 'claims:review:formal'],
    ['POST claims/:claimId/revoke', 'claims:review:formal'],
    ['POST conflicts/:conflictId/resolve', 'claims:review:formal'],
    ['POST seller-documents/:documentId/retry', 'claims:review:formal'],
    ['DELETE seller-documents/:documentId', 'claims:review:formal'],
  ];
  for (const [sig, requiredScope] of ENGINE_ADMIN_SCOPES) {
    const scopes = engineControllerRoutes.get(sig);
    check(Array.isArray(scopes) && scopes.includes(requiredScope),
      `引擎 ${sig} 必须要求 ${requiredScope}（当前: ${JSON.stringify(scopes)}）`);
  }
  const ENGINE_MEMBER_ROUTES = [
    'POST companies/:companyId/seller-documents/presign',
    'PUT companies/:companyId/seller-documents/:documentId/content',
    'POST companies/:companyId/seller-documents/:documentId/multipart/init',
    'PUT companies/:companyId/seller-documents/:documentId/parts/:partNumber',
    'POST companies/:companyId/seller-documents/:documentId/multipart/complete',
    'POST companies/:companyId/seller-documents/:documentId/commit',
    'POST companies/:companyId/seller-documents/:documentId/claim-previews',
    'POST companies/:companyId/seller-documents/:documentId/claim-drafts',
    'POST companies/:companyId/profile-suggestions',
    'POST companies/:companyId/understanding/recompute',
    'POST companies/:companyId/website-candidates',
    'POST companies/:companyId/claims',
    'POST companies/:companyId/claim-drafts',
  ];
  for (const sig of ENGINE_MEMBER_ROUTES) {
    const scopes = engineControllerRoutes.get(sig);
    check(Array.isArray(scopes) && scopes.length > 0 && scopes.every((s) => memberScopes.has(s)),
      `引擎成员路由 ${sig} 要求了 saas-member 未持有的 scope: ${JSON.stringify(scopes)}`);
  }
}

console.log('服务合同通过，恢复事件 %d，重放类型 %d，卖家治理路由 %d，%s', events.length, replay.length,
  governedSellerRoutes.length,
  backend ? '已比对指定引擎事件、联系人刷新字段、寻源终态与卖家权限范围' : '未提供引擎，仅校验仓内声明');
