// Run at the SaaS repo root. Pass --backend <checkout> to compare an explicit
// engine revision. Read declarations as data without importing either app.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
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

// The pinned client is for the current pair. Rolling deployment combinations
// are exercised separately and must never relax this comparison.
const employeeRole = 'saas-customer-reader';
const employeeScope = 'customer:scoped:read';
const employeeRoot = '/api/v1/employee-leads';
const callback = '/api/internal/v1/employee-lead-authority';
const employeeRoutes = {
  list: ['query', 'detail', 'legacy-handoff'],
  delivery: ['delivery', 'company-check'],
  contacts: ['candidates', 'verify'],
};
const employeePath = name => name === 'list' ? employeeRoot : employeeRoot + '/{leadId}/' + name;
const employeePaths = Object.keys(employeeRoutes).map(employeePath);
const exact = (label, actual, expected) => check(isDeepStrictEqual(actual, expected), '员工客户合同不一致 ' + label);
exact(employeeRole, roleScopes[employeeRole], [employeeScope]);
for (const [role, scopes] of Object.entries(roleScopes)) {
  check(role === employeeRole || !scopes.includes(employeeScope), role + ' 不得持有 ' + employeeScope);
}
for (const r of bffRouteEntries) {
  check(![r.enginePath, r.saasPath].some(path => /(?:^|\/)employee-lead(?:s|-authority)(?:\/|$)/.test(path)),
    '员工读取和内部回查不得走通用透传');
}

const specText = read('packages/engine-client/src/openapi.json');
const spec = JSON.parse(specText);
const statuses = ['QUALIFIED', 'CONTACTED', 'CONVERTED'];
const queues = ['recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold'];
const employeeErrors = {
  400: ['VALIDATION_ERROR'], 401: ['TOKEN_MISSING', 'TOKEN_INVALID', 'AUTH_REQUIRED'],
  403: ['TOKEN_SCOPE_INVALID', 'WORKSPACE_NOT_ADMITTED', 'SCOPE_REQUIRED', 'CUSTOMER_ACTION_DENIED'],
  404: ['EMPLOYEE_LEAD_NOT_FOUND'], 409: ['CUSTOMER_VIEW_CHANGED'], 502: ['CUSTOMER_CONTRACT_MISMATCH'],
  503: ['CUSTOMER_READ_UNAVAILABLE'],
};
function checkEmployeeReads(paths) {
  const text = { type: 'string' }, id = { ...text, format: 'uuid' }, hash = { ...text, pattern: '^[0-9a-f]{64}$' };
  const time = { ...text, format: 'date-time' }, expiry = { ...time, nullable: true }, optionalText = { ...text, nullable: true };
  const version = { type: 'integer', minimum: 1 }, count = { type: 'integer', minimum: 0 }, flag = { type: 'boolean' };
  const choice = (...values) => ({ ...text, enum: values });
  const array = items => ({ type: 'array', items });
  const closed = (properties, optional) => ({ type: 'object', additionalProperties: false, properties,
    required: Object.keys(properties).filter(k => k !== optional) });
  const content = schema => ({ 'application/json': { schema } });
  const status = choice(...statuses), queue = choice(...queues);
  const filters = { q: { ...text, minLength: 1, maxLength: 100 }, icpId: id, status, queue,
    limit: { ...version, maximum: 100 }, afterLeadId: id, orderVersion: hash };
  const company = { companyName: text, domain: optionalText, country: optionalText };
  const summary = { leadId: id, buyerCompanyId: id, icpId: id, ...company, status, queue };
  const companyChannels = array(closed({ kind: choice('email', 'contact_form'), value: text }));
  const contacts = array(closed({ contactId: id, contactPointId: id, name: optionalText,
    nameDerivedPendingReview: flag, email: { ...text, format: 'email' } }));
  const data = {
    query: closed({ items: array(closed(summary)), totalLeads: count, totalBuyers: count,
      byQueue: closed(Object.fromEntries(queues.map(k => [k, count]))), nextAfterLeadId: { ...id, nullable: true } }),
    detail: closed({ ...summary, deliveries: array(closed({ qualifiedLeadId: id, deliveredAt: time, validUntil: expiry })) }, 'deliveries'),
    'legacy-handoff': closed({ lead: closed(summary), hasChannel: flag, suppressed: flag, sanctionsHold: flag }),
    delivery: closed({ leadId: id, qualifiedLeadId: id, ...company, validUntil: expiry, companyChannels,
      publicRoles: array(closed({ title: optionalText, department: optionalText })) }),
    'company-check': closed({ companyChannels }), candidates: closed({ contacts }), verify: closed({ contacts }),
  };
  const lead = { leadId: id, buyerCompanyId: id, icpId: id, engagementId: id, engagementVersion: version };
  const delivery = { ...lead, deliveryId: id, qualifiedLeadId: id, qualificationEventId: id,
    contactRevision: { ...version, nullable: true }, contactSetDigest: hash };
  const targets = { detail: lead, 'legacy-handoff': lead, delivery, 'company-check': delivery, candidates: delivery,
    verify: { ...delivery, contactId: id, contactPointId: id } };
  function variant(action) {
    const purpose = action === 'candidates' ? choice('employee.customer', 'legacy.assigned-draft')
      : choice(['company-check', 'legacy-handoff', 'verify'].includes(action) ? 'legacy.assigned-draft' : 'employee.customer');
    return closed({ data: data[action], meta: closed({
      requestId: id, requestDigest: hash, workspaceId: id, membershipId: id, authorityRef: hash, scopeVersion: hash,
      action: choice(action), purpose, fieldProfile: choice(action), validUntil: time,
      ...(action === 'query' ? { orderVersion: hash } : { resolvedSellerId: id, target: closed(targets[action]) }),
      ...(action === 'detail' ? { staleQualifiedLeadIds: array(id) } : {}),
    }, 'staleQualifiedLeadIds') });
  }
  same('员工读取路径', Object.keys(paths).filter(p => p === employeeRoot || p.startsWith(employeeRoot + '/')), employeePaths);
  for (const [path, item] of Object.entries(paths)) {
    check(!path.endsWith('/employee-lead-authority'), '回查 POST 不属于引擎对外合同');
    for (const [verb, op] of Object.entries(item)) {
      if (op?.['x-required-scopes']?.includes(employeeScope)) {
        check(verb === 'get' && employeePaths.includes(path), '非专用操作声明了 ' + employeeScope);
      }
    }
  }
  for (const [name, actions] of Object.entries(employeeRoutes)) {
    const path = employeePath(name);
    exact(path, Object.keys(paths[path]), ['get']);
    const op = paths[path].get;
    exact(path, op.operationId, 'EmployeeLeadController_' + name + '_v1');
    check(!Object.hasOwn(op, 'requestBody'), path + ' 不允许请求体');
    exact(path + ' bearer', op.security, [{ bearer: [] }]);
    exact(path + ' scope', op['x-required-scopes'], [employeeScope]);
    const params = name === 'list' ? filters : { leadId: id };
    same(path + ' parameters', op.parameters.map(p => p.name), Object.keys(params));
    for (const { name: key, description: _description, ...p } of op.parameters) {
      exact(path + ' ' + key, p, { in: name === 'list' ? 'query' : 'path', required: name !== 'list', schema: params[key] });
    }
    same(path + ' responses', Object.keys(op.responses), ['200', ...Object.keys(employeeErrors)]);
    exact(path + ' cache', op.responses[200].headers, { 'Cache-Control': { schema: choice('private, no-store') } });
    exact(path + ' ' + actions.join('/'), op.responses[200].content, content({ oneOf: actions.map(variant) }));
    for (const [code, errors] of Object.entries(employeeErrors)) {
      const details = code === '403' ? { details: closed({ required: array(choice(employeeScope)) }) } : {};
      exact(path + ' ' + code, op.responses[code].content,
        content(closed({ error: closed({ code: choice(...errors), message: text, ...details }, 'details') })));
    }
  }
}
checkEmployeeReads(spec.paths);
exact('固定合同摘要', createHash('sha256').update(specText).digest('hex'), pin.specDigest.replaceAll('-', '').toLowerCase());

// The reverse POST is intentionally absent from engine OpenAPI. Compare the
// actual Nest endpoint, strict request schema, reply and HTTPS client as data.
const requestKeys = ['workspaceId', 'userId', 'exp', 'claim'];
const claimKeys = ['v', 'actorKind', 'enterpriseId', 'membershipId', 'sessionRef', 'authorityRef',
  'action', 'purpose', 'fieldProfile', 'requestId', 'issuedAt', 'requestDigest'];
const replyKeys = ['allowed', 'complete', 'requestId', 'requestDigest', 'workspaceId', 'membershipId',
  'sessionRef', 'authorityRef', 'action', 'purpose', 'fieldProfile', 'scopeVersion', 'validUntil', 'rows'];
const targetKeys = ['leadId', 'icpId', 'buyerCompanyId', 'engagementId', 'engagementVersion'];
function syntax(file) {
  const src = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  check(!src.parseDiagnostics.length, file + ': parse failed');
  return src;
}
function nodes(root, match) {
  const result = [];
  function visit(node) {
    if (match(node)) result.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return result;
}
function one(root, match, label) {
  const found = nodes(root, match);
  exact(label + ' 声明数', found.length, 1);
  return found[0];
}
function objectKeys(expr, label) {
  check(expr && ts.isObjectLiteralExpression(expr), label + ' 需要对象字面量');
  return expr.properties.map(p => {
    check((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && ts.isIdentifier(p.name),
      label + ' 需要明确字段');
    return p.name.text;
  });
}
// Compare the actual dotted callee so line breaks around a chained method
// do not change the contract. Keep computed and optional calls out.
function calleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (!ts.isPropertyAccessExpression(expr) || expr.questionDotToken) return null;
  const left = calleeName(expr.expression);
  return left && left + '.' + expr.name.text;
}
const callNamed = name => node =>
  ts.isCallExpression(node) && !node.questionDotToken && calleeName(node.expression) === name;
const variableNamed = name => node => ts.isVariableDeclaration(node) && node.name.getText() === name;
function checkTicketLimit(root, issuedAt) {
  const comparison = one(root, n => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.GreaterThanToken &&
    n.left.getText().replace(/\s/g, '') === 'exp-' + issuedAt, '专用票据时限');
  exact('专用票据时限', comparison.right.getText(), '15');
}
function checkAuthorityEndpoint() {
  const signer = syntax('apps/server/src/service/engine-token.signer.ts');
  const mint = one(signer, n => ts.isMethodDeclaration(n) && n.name.getText() === 'mintEmployeeLeadRead', '员工签发');
  checkTicketLimit(mint, 'claim.issuedAt');
  const jwt = one(mint, n => ts.isNewExpression(n) && n.expression.getText() === 'SignJWT', '员工 JWT').arguments[0];
  same('员工 JWT', objectKeys(jwt, 'JWT'), ['workspace', 'roles', 'employeeLeadRead']);
  exact('员工 JWT 角色', stringArray(jwt.properties.find(p => p.name.text === 'roles').initializer, 'roles'), [employeeRole]);
  const header = one(mint, n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
    n.expression.name.text === 'setProtectedHeader', '员工 JWT 头').arguments[0];
  exact('专用票据类型', stringProp(header, 'typ'), 'employee-lead-read+jwt');
  exact('员工签名算法', stringProp(header, 'alg'), 'RS256');
  const access = syntax('apps/server/src/tenant/employee-customer-access.ts');
  const schema = (name, call) => one(one(access, variableNamed(name), name), callNamed(call), name).arguments[0];
  same('受限动作', stringArray(schema('actionSchema', 'z.enum'), 'actionSchema'), Object.values(employeeRoutes).flat());
  same('回查请求', objectKeys(schema('customerCheckSchema', 'z.strictObject'), 'request'), requestKeys);
  same('回查声明', objectKeys(schema('customerClaimSchema', 'z.strictObject'), 'claim'), [...claimKeys, 'target']);
  same('跟进绑定', objectKeys(schema('ownerTarget', 'z.strictObject'), 'ownerTarget'), targetKeys);
  same('交付绑定', objectKeys(schema('deliveryTarget', 'ownerTarget.extend'), 'deliveryTarget'),
    ['deliveryId', 'qualifiedLeadId', 'qualificationEventId', 'contactRevision', 'contactSetDigest']);
  same('原人原点', objectKeys(schema('pointTarget', 'deliveryTarget.extend'), 'pointTarget'), ['contactId', 'contactPointId']);
  const file = 'apps/server/src/tenant/employee-customer-authority.controller.ts';
  const controller = syntax(file);
  exact('内部路由', [...readEngineControllerScopes(file).keys()], ['POST ' + callback.slice(1)]);
  const method = one(controller, ts.isMethodDeclaration, callback);
  exact('回查状态', one(method, callNamed('HttpCode'), 'HttpCode').arguments[0].text, '200');
  checkTicketLimit(method, 'claim.issuedAt');
  one(method, callNamed('assertInternalTls'), '内部 TLS');
  one(method, callNamed('customerCheckSchema.safeParse'), '回查解析');
  const response = one(method, variableNamed('response'), '回查回执').initializer;
  same('回查回执', objectKeys(response, 'response'), replyKeys);
  for (const key of ['requestId', 'requestDigest', 'workspaceId', 'membershipId', 'sessionRef', 'authorityRef',
    'action', 'purpose', 'fieldProfile']) {
    const binding = response.properties.find(p => p.name.text === key);
    check(ts.isShorthandPropertyAssignment(binding) || binding.initializer?.getText() === key, '回查绑定错误 ' + key);
  }
  for (const key of ['allowed', 'complete']) {
    check(response.properties.some(p => p.name.text === key && p.initializer?.kind === ts.SyntaxKind.TrueKeyword),
      '回查回执必须明确 ' + key);
  }
  const limit = one(method, callNamed('Buffer.byteLength'), '回查字节限制').parent;
  check(ts.isBinaryExpression(limit) && limit.operatorToken.kind === ts.SyntaxKind.GreaterThanToken &&
    limit.right.getText().replace(/\s/g, '') === '4*1024*1024', '回查响应保护上限必须为 4 MiB');
}
checkAuthorityEndpoint();

function checkAuthorityClient(root) {
  const auth = join(root, 'apps/api/src/auth/employee-lead-read.ts');
  const config = join(root, 'apps/api/src/runtime/employee-lead-read.config.ts');
  const client = join(root, 'apps/api/src/platform-authority/employee-lead-authority.ts');
  for (const [name, value] of Object.entries({ EMPLOYEE_LEAD_ROLE: employeeRole,
    EMPLOYEE_LEAD_SCOPE: employeeScope, EMPLOYEE_LEAD_TYPE: 'employee-lead-read+jwt' })) {
    exact(name, parseVariable(auth, name).text, value);
  }
  checkTicketLimit(syntax(auth), 'iat');
  const authKeys = declarations(auth);
  same('引擎声明', authKeys('CLAIM_KEYS'), claimKeys);
  same('引擎跟进绑定', authKeys('TARGET_KEYS'), targetKeys);
  const operations = parseVariable(auth, 'operations');
  same('引擎受限操作', objectKeys(operations, 'operations'), Object.keys(employeeRoutes));
  for (const p of operations.properties) {
    same(p.name.text, stringArray(p.initializer, p.name.text), employeeRoutes[p.name.text]);
  }
  exact('回查路径', parseVariable(config, 'EMPLOYEE_LEAD_AUTHORITY_PATH').text, callback);
  exact('回查超时', parseVariable(config, 'EMPLOYEE_LEAD_AUTHORITY_TIMEOUT_MS').text, '2000');
  const settings = syntax(config);
  const limit = one(settings, variableNamed('EMPLOYEE_LEAD_MAX_RESPONSE_BYTES'), '回查响应上限');
  exact('回查响应上限', limit.initializer.getText().replace(/\s/g, ''), '4*1024*1024');
  const src = syntax(client);
  const request = one(src, callNamed('request'), '回查 HTTPS');
  exact('回查端点', request.arguments[0].getText(), 'config.endpoint');
  exact('回查方法', stringProp(request.arguments[1], 'method'), 'POST');
  const body = one(src, callNamed('JSON.stringify'), '回查请求').arguments[0];
  same('引擎回查请求', objectKeys(body, 'body'), requestKeys);
  exact('回查请求绑定', Object.fromEntries(body.properties.map(p => [p.name.text, p.initializer.getText()])),
    { workspaceId: 'ctx.workspaceId', userId: 'ctx.userId', exp: 'read.exp', claim: 'read.claim' });
  const keys = declarations(client);
  same('引擎回查回执', keys('REPLY_KEYS'), replyKeys);
  same('可见范围行', keys('SUMMARY_KEYS'), ['leadId', 'buyerCompanyId', 'icpId', 'sellerBinding', 'expectedSellerId']);
  same('交付引用', keys('REF_KEYS'), ['deliveryId', 'qualifiedLeadId', 'qualificationEventId', 'snapshotVersion',
    'icpVersion', 'contactRevision', 'evidenceDigest', 'validUntil', 'deliveredAt']);
  const denial = one(src, n => ts.isSwitchStatement(n) && n.expression.getText() === 'raw.code', '回查拒绝');
  same('回查拒绝码', denial.caseBlock.clauses.filter(ts.isCaseClause).map(c => c.expression.text),
    ['AUTH_REQUIRED', 'CUSTOMER_ACTION_DENIED', 'NOT_FOUND', 'CUSTOMER_VIEW_CHANGED', 'CUSTOMER_READ_UNAVAILABLE']);
}

const productMd = read('apps/web/PRODUCT.md');
check(!productMd.includes('待专项裁决'), 'apps/web/PRODUCT.md 仍残留过时的「待专项裁决」口径');

if (backend !== undefined) {
  exact('指定引擎 OpenAPI 与固定合同', json(join(backend, 'packages/contracts/openapi/openapi.json')), spec);
  checkAuthorityClient(backend);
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
  backend ? '已比对指定引擎 OpenAPI、员工读取与回查、事件、联系人刷新字段、寻源终态与卖家权限范围' : '未提供引擎，仅校验仓内声明');
