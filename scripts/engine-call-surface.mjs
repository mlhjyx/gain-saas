import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";

const root = "apps/server";
const config = ts.readConfigFile(root + "/tsconfig.json", ts.sys.readFile);
const project = ts.parseJsonConfigFileContent(config.config, ts.sys, resolve(root));
const files = project.fileNames.filter(
  (file) => file.includes("/src/") && !/\.(spec|test)\.ts$/.test(file),
);
const program = ts.createProgram(files, project.options);
const checker = program.getTypeChecker();
const methods = new Set(["call", "callForWorkspace", "openStream", "callWithToken"]);
const calls = new Map();
const sinks = [];
const directFetches = [];
const operations = new Map();
const errors = [];
const pin = JSON.parse(readFileSync("packages/engine-client/src/openapi.json"));
const shape = (path) => path.replace(/:[\w]+|\{[^/}]+\}/g, "{}");
const pinPaths = new Map(
  Object.entries(pin.paths).map(([path, verbs]) => [
    shape(path.replace(/^\/api\/v1/, "")),
    { path, verbs },
  ]),
);
function register(method, path, source) {
  const pinned = pinPaths.get(shape(path.replace(/^\/api\/v1(?=\/)/, "")));
  if (!pinned?.verbs[method.toLowerCase()]) {
    errors.push(relative(".", source.fileName) + " calls outside pin: " + method + " " + path);
    return;
  }
  const key = method + " " + pinned.path;
  if (!operations.has(key)) operations.set(key, { method, path: pinned.path, sources: new Set() });
  operations.get(key).sources.add(relative(".", source.fileName));
}

function walk(node, callback) {
  callback(node);
  ts.forEachChild(node, (child) => walk(child, callback));
}
const routes = [];
for (const file of files) {
  const source = program.getSourceFile(file);
  walk(source, (node) => {
    if (
      file.endsWith("/bff/routes.ts") &&
      ts.isVariableDeclaration(node) &&
      node.name.getText() === "BFF_ROUTES"
    ) {
      for (const row of node.initializer.elements) {
        const values = Object.fromEntries(
          row.properties.map((p) => [p.name.getText(), p.initializer.text]),
        );
        assert.ok(values.method && values.enginePath, "nonliteral BFF route");
        routes.push([values.method, values.enginePath, source]);
      }
    }
    if (ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node)) {
      const access = ts.isElementAccessExpression(node) ? node.argumentExpression : node.name;
      const directInvocation = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (!directInvocation || ts.isElementAccessExpression(node)) {
        const decl = checker.getSymbolAtLocation(access)?.valueDeclaration;
        if (
          decl &&
          methods.has(decl.name?.getText()) &&
          ["EngineHttp", "OpsEngineClient"].includes(decl.parent.name?.getText())
        ) {
          throw Error("indirect transport reference requires finite call sites: " + node.getText());
        }
        if (
          ts.isElementAccessExpression(node) &&
          ["EngineHttp", "OpsEngineClient"].includes(
            checker.getNonNullableType(checker.getTypeAtLocation(node.expression)).getSymbol()
              ?.name,
          )
        ) {
          throw Error("computed engine method: " + node.getText());
        }
      }
    }
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    if (callee.getText() === "fetch" && !file.includes("/src/scripts/")) {
      const owner = ts.findAncestor(node, ts.isMethodDeclaration);
      const transport =
        (file.endsWith("/bff/engine-http.ts") && methods.has(owner?.name.getText())) ||
        (file.endsWith("/ops/ops-engine.client.ts") && owner?.name.getText() === "dispatch");
      // OAuth tokens go to the customer's provider, outside the engine contract.
      const oauth =
        file.endsWith("/outreach/outreach-oauth.service.ts") &&
        owner?.name.getText() === "postToken" &&
        node.arguments[0].getText() === "tokenUrl";
      if (!transport && !oauth) directFetches.push(node);
    }
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
    // Resolve method symbols (including aliases) without loading the full diagnostics graph.
    const declaration = checker.getResolvedSignature(node)?.declaration;
    if (!declaration) {
      if (methods.has(name) && /engine/i.test(callee.getText()))
        throw Error("unresolved transport " + callee.getText());
      return;
    }
    if (!calls.has(declaration)) calls.set(declaration, []);
    calls.get(declaration).push(node);
    if (
      methods.has(declaration.name?.getText()) &&
      ["EngineHttp", "OpsEngineClient"].includes(declaration.parent.name?.getText())
    ) {
      const index = declaration.name.getText() === "callForWorkspace" ? 2 : 1;
      sinks.push([node, node.arguments[index], node.arguments[index + 1]]);
    }
  });
}

function evaluate(expr, bindings) {
  if (ts.isStringLiteralLike(expr)) return expr.text.split("?")[0];
  if (ts.isTemplateExpression(expr)) {
    let value = expr.head.text;
    for (const span of expr.templateSpans) {
      if (value.includes("?")) break;
      const part = span.expression.getText();
      const decl =
        ts.isIdentifier(span.expression) &&
        checker.getSymbolAtLocation(span.expression)?.valueDeclaration;
      if (decl && bindings.has(decl)) {
        value += evaluate(bindings.get(decl), bindings) + span.literal.text;
        continue;
      }
      if (
        value === "" &&
        span.literal.text.startsWith("/api/v1/") &&
        decl &&
        ts.isVariableDeclaration(decl) &&
        ["engineOrigin.replace", "this.config.ENGINE_ORIGIN.replace"].includes(
          decl.initializer?.expression?.getText(),
        )
      ) {
        value = span.literal.text;
        continue;
      }
      assert.ok(
        value.endsWith("/") &&
          /^(?:$|[/?])/.test(span.literal.text) &&
          /^(?:encodeURIComponent\(\w+\)|(?:\w+\.)*\w*(?:Id|Key|Number|Seq))$/.test(part),
        "unresolved dynamic route segment " + part,
      );
      value += "{}" + span.literal.text;
    }
    return value.split("?")[0];
  }
  if (ts.isIdentifier(expr)) {
    const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    if (bindings.has(decl)) return evaluate(bindings.get(decl), bindings);
    if (decl && ts.isVariableDeclaration(decl) && decl.parent.flags & ts.NodeFlags.Const)
      return evaluate(decl.initializer, bindings);
  }
  if (ts.isNewExpression(expr) && expr.expression.getText() === "URL")
    return evaluate(expr.arguments[0], bindings);
  if (ts.isCallExpression(expr)) {
    if (ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "toString")
      return evaluate(expr.expression.expression, bindings);
    const fn = checker.getResolvedSignature(expr)?.declaration;
    if (fn?.body) {
      const returns = [];
      walk(fn.body, (statement) => {
        if (ts.isReturnStatement(statement)) returns.push(statement);
      });
      if (returns.length === 1) {
        const next = new Map(bindings);
        fn.parameters.forEach((param, i) => next.set(param, expr.arguments[i]));
        return evaluate(returns[0].expression, next);
      }
    }
  }
  if (ts.isConditionalExpression(expr)) {
    const yes = evaluate(expr.whenTrue, bindings);
    const no = evaluate(expr.whenFalse, bindings);
    assert.equal(yes, no, "route branches with different paths need explicit finite enumeration");
    return yes;
  }
  throw Error("unresolved transport expression " + expr.getText());
}

function collect(site, method, path, bindings, stack) {
  const fn = ts.findAncestor(site, ts.isMethodDeclaration);
  if (
    site.getSourceFile().fileName.endsWith("/bff/bff.module.ts") &&
    method.getText() === "route.method" &&
    path.getText() === "fillParams(route.enginePath, params)"
  ) {
    assert.ok(routes.length, "BFF route list is empty");
    for (const route of routes) register(...route);
    return;
  }
  const forwarded = [method, path].some(
    (arg) =>
      ts.isIdentifier(arg) &&
      fn?.parameters.includes(checker.getSymbolAtLocation(arg)?.valueDeclaration),
  );
  if (forwarded && !stack.has(fn)) {
    const callers = calls.get(fn);
    assert.ok(callers?.length, "no finite callers for " + fn.name.getText());
    for (const caller of callers) {
      const next = new Map(bindings);
      fn.parameters.forEach((param, i) => next.set(param, caller.arguments[i]));
      collect(caller, method, path, next, new Set([...stack, fn]));
    }
    return;
  }
  register(evaluate(method, bindings), evaluate(path, bindings), site.getSourceFile());
}
assert.ok(sinks.length && routes.length, "missing transport or route table");
for (const args of sinks) {
  try {
    collect(...args, new Map(), new Set());
  } catch (error) {
    const site = args[0],
      file = site.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(site.getStart()).line + 1;
    errors.push(relative(".", file.fileName) + ":" + line + " " + error.message);
  }
}
for (const node of directFetches) {
  const [url, options] = node.arguments;
  let method = "GET";
  if (options) {
    assert.ok(
      ts.isObjectLiteralExpression(options) && options.properties.every(ts.isPropertyAssignment),
      "dynamic fetch options at " + node.getSourceFile().fileName,
    );
    const entry = options.properties.find((p) => p.name.getText() === "method");
    if (entry) method = evaluate(entry.initializer, new Map());
  }
  register(method, evaluate(url, new Map()), node.getSourceFile());
}
if (errors.length) throw Error([...new Set(errors)].join("\n"));
const output = {
  schemaVersion: 1,
  operations: [...operations]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, op]) => ({ ...op, sources: [...op.sources].sort() })),
};
const target = "packages/engine-client/used-operations.json";
const expected = JSON.stringify(output, null, 2) + "\n";
if (process.argv.includes("--write")) writeFileSync(target, expected);
else assert.ok(readFileSync(target, "utf8") === expected, "regenerate " + target + " with --write");
console.log(
  sinks.length +
    " transport sites, " +
    routes.length +
    " BFF routes, " +
    directFetches.length +
    " direct fetch sites, " +
    operations.size +
    " unique operations",
);
