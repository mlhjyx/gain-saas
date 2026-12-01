import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VALID_SHARD_WEIGHTS, verifyUnion } from "./verify-playwright-count.mjs";

/**
 * Prerequisite: requires `/usr/bin/python3` with system `python3-yaml` (`PyYAML`),
 * matching CI's `Ensure system workflow parser` step and README development setup.
 * Fails closed with a clear diagnostic when `PyYAML` is absent (never skips silently).
 */
export function assertPythonYamlAvailable(pythonBin = "/usr/bin/python3", pythonArgs = ["-I"]) {
  try {
    execFileSync(pythonBin, [...pythonArgs, "-c", "import yaml"], { stdio: "pipe" });
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
    throw new Error(
      `Missing required Python PyYAML dependency for ${pythonBin} (${pythonArgs.join(" ")}). ` +
        `Install system package 'python3-yaml' before running pnpm test (test fails closed and is never skipped). ` +
        `Underlying error: ${detail}`,
    );
  }
}

function readWorkflowShardConfig() {
  assertPythonYamlAvailable();
  const out = execFileSync(
    "/usr/bin/python3",
    [
      "-I",
      "-c",
      [
        "import json, yaml",
        "doc = yaml.load(open('.github/workflows/ci.yml'), Loader=yaml.BaseLoader)",
        "matrix = doc['jobs']['e2e-shard']['strategy']['matrix']",
        "build_steps = doc['jobs']['e2e-build']['steps']",
        "pack_step = next(s for s in build_steps if s.get('name') == 'Build shared + web (e2e 产物)')",
        "aggregate_steps = doc['jobs']['e2e']['steps']",
        "download = next(s for s in aggregate_steps if s.get('name') == 'Download web e2e bundle')",
        "union = next(s for s in aggregate_steps if s.get('name') == 'Verify e2e shard plan union')",
        "print(json.dumps({",
        "  'downloadId': download.get('id'),",
        "  'downloadBeforeUnion': aggregate_steps.index(download) < aggregate_steps.index(union),",
        "  'unionCondition': union['if'],",
        "  'shards': matrix['shard'],",
        "  'matrixWeights': matrix['weights'],",
        "  'producerWeights': pack_step.get('env', {}).get('PWTEST_SHARD_WEIGHTS')",
        "}))",
      ].join("\n"),
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  assert.ok(parsed.downloadBeforeUnion, "the aggregate must download before verifying the union");
  assert.equal(parsed.downloadId, "web_e2e_bundle");
  assert.equal(
    parsed.unionCondition,
    "${{ !cancelled() && needs.classify.outputs.web_e2e_needed == 'true' && steps.web_e2e_bundle.conclusion != 'failure' }}",
    "only an explicit download failure exempts the requested union check",
  );
  assert.deepEqual(parsed.shards, ["1", "2", "3", "4"]);
  assert.equal(parsed.matrixWeights.length, 1);
  const weights = parsed.matrixWeights[0];
  assert.match(weights, VALID_SHARD_WEIGHTS);
  assert.equal(
    parsed.producerWeights,
    weights,
    "e2e-build producer PWTEST_SHARD_WEIGHTS must match e2e-shard matrix weights",
  );
  return weights;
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

test("assertPythonYamlAvailable fails closed with actionable message when PyYAML cannot be imported", () => {
  assert.throws(
    () => assertPythonYamlAvailable("/usr/bin/python3", ["-S"]),
    /Missing required Python PyYAML dependency.*python3-yaml.*never skipped/,
  );
});

test("configured CI shard weights match between producer and shards and preserve exact 4-shard case union", () => {
  const weights = readWorkflowShardConfig();
  const full = listPlaywrightReport([], { PWTEST_SHARD_WEIGHTS: weights });
  const shards = [1, 2, 3, 4].map((index) =>
    listPlaywrightReport([`--shard=${index}/4`], { PWTEST_SHARD_WEIGHTS: weights }),
  );
  const summary = verifyUnion(full, shards);
  assert.equal(summary.total, 714, `expected 714 total Playwright cases, got ${summary.total}`);
  assert.equal(
    summary.totalActive,
    713,
    `expected 713 active Playwright cases, got ${summary.totalActive}`,
  );
  for (const shardCount of summary.shardCounts) {
    assert.ok(shardCount > 0, "expected every shard to contain cases");
  }
});
