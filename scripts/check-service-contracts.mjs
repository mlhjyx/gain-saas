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

function declarations(file) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, false);
  check(!source.parseDiagnostics.length, file + ': parse failed');
  const declarations = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations]);
  return name => {
    const matches = declarations.filter(entry => ts.isIdentifier(entry.name) && entry.name.text === name);
    check(matches.length === 1, file + ': expected one ' + name);
    let value = matches[0].initializer;
    if (value && ts.isAsExpression(value)) value = value.expression;
    if (value && ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'Set') {
      check(value.arguments?.length === 1, name + ': expected one Set argument');
      value = value.arguments[0];
    }
    check(value && ts.isArrayLiteralExpression(value) && value.elements.every(ts.isStringLiteralLike),
      name + ': expected literal array');
    const items = value.elements.map(item => item.text);
    unique(items, name);
    return items;
  };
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
}

const pin = json('packages/engine-client/engine-contract.lock.json');
check(typeof pin.pinnedFrom === 'string' && /(?:^|[@\s])(?:sha256:)?(?:[0-9a-f]{40}|[0-9a-f]{64})(?=$|\s)/i.test(pin.pinnedFrom),
  'pinnedFrom 缺少完整源码提交或镜像摘要');
const at = Date.parse(pin.pinnedAt);
check(typeof pin.pinnedAt === 'string' && Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === pin.pinnedAt,
  'pinnedAt 需要有效的 YYYY-MM-DD 日期');

console.log('服务合同通过，恢复事件 %d，重放类型 %d，%s', events.length, replay.length,
  backend ? '已比对指定引擎事件与寻源终态' : '未提供引擎，仅校验仓内声明');
