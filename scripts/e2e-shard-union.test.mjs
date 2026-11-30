import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyUnion } from "./verify-playwright-count.mjs";

function readWorkflowShardWeights() {
  const out = execFileSync(
    "/usr/bin/python3",
    [
      "-c",
      [
        "import json, yaml",
        "doc = yaml.load(open('.github/workflows/ci.yml'), Loader=yaml.BaseLoader)",
        "matrix = doc['jobs']['e2e-shard']['strategy']['matrix']",
        "print(json.dumps({'shards': matrix['shard'], 'weights': matrix['weights']}))",
      ].join("\n"),
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  assert.deepEqual(parsed.shards, ["1", "2", "3", "4"]);
  assert.equal(parsed.weights.length, 1);
  return parsed.weights[0];
}

function listPlaywrightReport(extraArgs, extraEnv) {
  const dir = mkdtempSync(join(tmpdir(), "pw-union-test-"));
  const jsonFile = join(dir, "list.json");
  try {
    execFileSync("pnpm", ["exec", "playwright", "test", "--list", ...extraArgs, "--reporter=json"], {
      env: { ...process.env, ...extraEnv, PLAYWRIGHT_JSON_OUTPUT_FILE: jsonFile },
      stdio: ["ignore", "ignore", "pipe"],
    });
    return JSON.parse(readFileSync(jsonFile, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("configured CI shard weights preserve exact 4-shard case union without drops or duplicates", () => {
  const weights = readWorkflowShardWeights();
  const full = listPlaywrightReport([], {});
  const shards = [1, 2, 3, 4].map((index) =>
    listPlaywrightReport([`--shard=${index}/4`], { PWTEST_SHARD_WEIGHTS: weights }),
  );
  const summary = verifyUnion(full, shards);
  assert.ok(summary.total >= 707, `unexpected total Playwright cases: ${summary.total}`);
  for (const shardCount of summary.shardCounts) {
    assert.ok(shardCount > 0, "expected every shard to contain cases");
  }
});
