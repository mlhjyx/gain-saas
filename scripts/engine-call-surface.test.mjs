import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
const script = resolve("scripts/engine-call-surface.mjs");

test("collects wrappers and rejects changed method, unbounded paths, and stale inventories", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-engine-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  mkdirSync(join(cwd, "apps/server/src/bff"), { recursive: true });
  mkdirSync(join(cwd, "packages/engine-client/src"), { recursive: true });
  write("apps/server/tsconfig.json", JSON.stringify({ include: ["src"] }));
  write(
    "apps/server/src/bff/routes.ts",
    "export const BFF_ROUTES = [{method:'GET',enginePath:'/items/:id'}];",
  );
  write(
    "packages/engine-client/src/openapi.json",
    JSON.stringify({ paths: { "/api/v1/items/{id}": { get: {} } } }),
  );
  const source = [
    "class EngineHttp { call(actor:string, method:string, path:string) {} }",
    "class Wrapper { constructor(private transport:EngineHttp) {}",
    "send(path:string) {return this.transport.call('actor','GET',path)}",
    "go(itemId:string) {return this.send(`/items/${itemId}`)} }",
  ].join("\n");
  const src = "apps/server/src/service.ts";
  write(src, source);
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  assert.equal(run("--write").status, 0);
  assert.equal(run().status, 0);
  const manifest = JSON.parse(
    readFileSync(join(cwd, "packages/engine-client/used-operations.json")),
  );
  assert.equal(manifest.operations.length, 1);
  write("packages/engine-client/used-operations.json", "{}");
  assert.match(run().stderr, /regenerate/);
  write(src, source.replace("'GET'", "'POST'"));
  assert.match(run().stderr, /outside pin: POST/);
  write(src, source.replace("this.send(`/items/${itemId}`)", "this.send(itemId)"));
  assert.match(run().stderr, /unresolved transport/);
});
