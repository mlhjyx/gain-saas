// Only infer calls with a statically known engine receiver, method and route shape.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function literal(node) {
  if (node && ts.isStringLiteralLike(node)) return node.text;
}

// Bind a single file, without resolving imports or loading project libraries.
// Looking up the declaration rather than a name distinguishes local wrappers,
// methods and shadowed constants. The program is only needed for indirect calls.
function bindings(src) {
  const options = { noResolve: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === src.fileName ? src : undefined;
  const checker = ts.createProgram([src.fileName], options, host).getTypeChecker();
  return node => checker.getSymbolAtLocation(node)?.valueDeclaration;
}

function templates(node, declaration, depth = 0) {
  if (!node || depth > 6) return [];
  const expand = child => templates(child, declaration, depth + 1);
  if (literal(node) !== undefined) return [node.text];
  if (ts.isTemplateExpression(node)) {
    return [node.head.text + node.templateSpans.map(s => '{}' + s.literal.text).join('')];
  }
  if (ts.isConditionalExpression(node)) return [...expand(node.whenTrue), ...expand(node.whenFalse)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const right = expand(node.right);
    return expand(node.left).flatMap(prefix => (right.length ? right : ['{}']).map(suffix => prefix + suffix));
  }
  if (ts.isIdentifier(node)) return expand(constValue(declaration(node)));
  return [];
}

function constValue(binding) {
  if (binding && ts.isVariableDeclaration(binding) && (binding.parent.flags & ts.NodeFlags.Const)) {
    return binding.initializer;
  }
}

// Recognise a forwarding helper only when the path parameter is passed
// unchanged. The HTTP verb can be fixed in the helper or passed by its caller.
function forwarder(method, path, declaration) {
  if (!path || !ts.isIdentifier(path)) return;
  const param = declaration(path);
  if (!param || !ts.isParameter(param)) return;
  const fn = param.parent;
  const methodIndex = literal(method) ? -1 : fn.parameters.indexOf(declaration(method));
  if (!literal(method) && methodIndex < 0) return;
  const binding = ts.isArrowFunction(fn) && constValue(fn.parent) === fn ? fn.parent : fn;
  return { binding, pathIndex: fn.parameters.indexOf(param), method: literal(method), methodIndex };
}

function fetchMethods(options) {
  if (!options) return ['GET'];
  if (!ts.isObjectLiteralExpression(options) || options.properties.some(prop =>
    ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name))) return [];
  const method = options.properties.find(prop => prop.name?.text === 'method');
  if (!method) return ['GET'];
  const value = method.initializer;
  if (value && ts.isConditionalExpression(value)) {
    const verbs = [literal(value.whenTrue), literal(value.whenFalse)];
    return verbs.every(Boolean) ? verbs : [];
  }
  return value && literal(value) ? [literal(value)] : [];
}

function isEngineOrigin(node, declaration) {
  if (!node) return false;
  if (isEngineOriginRef(node, declaration)) return true;
  if (!ts.isIdentifier(node)) return false;
  const base = constValue(declaration(node));
  return !!base && ts.isCallExpression(base) && ts.isPropertyAccessExpression(base.expression) &&
    base.expression.name.text === 'replace' && base.arguments[0] && ts.isRegularExpressionLiteral(base.arguments[0]) &&
    literal(base.arguments[1]) === '' && isEngineOriginRef(base.expression.expression, declaration);
}

function isEngineOriginRef(node, declaration) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'ENGINE_ORIGIN';
  if (!ts.isIdentifier(node) || node.text !== 'engineOrigin') return false;
  const binding = declaration(node);
  return !!binding && ts.isParameter(binding);
}

function fetchPaths(input, declaration) {
  const value = node => ts.isIdentifier(node) ? constValue(declaration(node)) : node;
  let url = value(input);
  if (!url) return [];
  if (ts.isTemplateExpression(url) && !url.head.text && isEngineOrigin(url.templateSpans[0].expression, declaration)) {
    return templates(url, declaration).map(path => path.slice(2));
  }

  // A local URL builder may set search parameters. Follow its direct URL
  // return, not an arbitrary call whose name happens to contain "engine".
  let builder;
  if (ts.isCallExpression(url)) {
    const method = declaration(url.expression);
    if (!method || !ts.isMethodDeclaration(method) || !method.body) return [];
    const returns = method.body.statements.filter(ts.isReturnStatement);
    const result = returns.length === 1 && returns[0].expression;
    if (!result || !ts.isCallExpression(result) || !ts.isPropertyAccessExpression(result.expression) ||
        result.expression.name.text !== 'toString') return [];
    builder = { method, args: url.arguments };
    url = value(result.expression.expression);
  }
  if (!url || !ts.isNewExpression(url) || url.expression.getText() !== 'URL' ||
      !isEngineOrigin(url.arguments?.[1], declaration)) return [];
  const path = url.arguments[0];
  if (builder && ts.isTemplateExpression(path) && path.head.text === '/api/v1' &&
      path.templateSpans.length === 1 && !path.templateSpans[0].literal.text) {
    const param = declaration(path.templateSpans[0].expression);
    const index = builder.method.parameters.indexOf(param);
    return templates(builder.args[index], declaration).map(suffix => '/api/v1' + suffix);
  }
  return templates(path, declaration);
}

export function directUsage(root, file, record) {
  const text = readFileSync(new URL(file, root), 'utf8');
  if (!/\bengine(?:Http|Origin)?\b|ENGINE_ORIGIN/.test(text)) return;
  const src = ts.createSourceFile('usage.ts', text, ts.ScriptTarget.Latest, true);
  let lookup;
  const declaration = node => (lookup ??= bindings(src))(node);
  const wrappers = [];
  const calls = [];
  const emit = (method, expr) => {
    if (method) for (const path of templates(expr, declaration)) record(method, '/api/v1' + path);
  };
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(src);
      const args = node.arguments;
      if (/^(?:(?:this\.)?engine|(?:deps\.)?engineHttp)!?\.(call|callForWorkspace)$/.test(name)) {
        const i = name.endsWith('call') ? 1 : 2;
        emit(literal(args[i]), args[i + 1]);
        const forwarded = forwarder(args[i], args[i + 1], declaration);
        if (forwarded) wrappers.push(forwarded);
      } else if (name === 'fetch' && args[0]) {
        const methods = fetchMethods(args[1]);
        for (const method of methods) for (const path of fetchPaths(args[0], declaration)) record(method, path);
      } else {
        calls.push(node);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(src);
  if (!wrappers.length) return;
  for (const call of calls) {
    const target = declaration(call.expression);
    for (const wrapper of wrappers) {
      if (wrapper.binding !== target) continue;
      emit(wrapper.method ?? literal(call.arguments[wrapper.methodIndex]), call.arguments[wrapper.pathIndex]);
    }
  }
}
