import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const EXECUTED_STATUSES = new Set(["passed", "failed", "timedOut"]);
export const SHARD_SPECS = ["1/4", "2/4", "3/4", "4/4"];
export const VALID_SHARD_SPEC = /^[1-4]\/4$/;
export const VALID_SHARD_WEIGHTS = /^(?:[1-9]\d*)(?::[1-9]\d*){3}$/;

function cleanGitEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith("GIT_") && v !== undefined) out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = "0";
  out.GIT_NO_REPLACE_OBJECTS = "1";
  return out;
}

function sha256Bytes(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function count(suite) {
  const executed = (suite.specs ?? [])
    .flatMap((spec) => spec.tests)
    .filter((test) => test.results.some((result) => EXECUTED_STATUSES.has(result.status)));
  return executed.length + (suite.suites ?? []).reduce((sum, child) => sum + count(child), 0);
}

export function extractCases(report, mode = "all") {
  const cases = [];
  function walk(suite, parents) {
    const title = suite.title ?? "";
    const nextParents = title ? [...parents, title] : parents;
    for (const spec of suite.specs ?? []) {
      const file = spec.file ?? nextParents[0] ?? "";
      const chain = [...nextParents.slice(1), spec.title].filter(Boolean).join(" › ");
      for (const item of spec.tests ?? []) {
        const project = item.projectName ?? "";
        const results = item.results ?? [];
        const executed = results.some((r) => EXECUTED_STATUSES.has(r.status));
        const expectedStatus = item.expectedStatus ?? "passed";
        const key = `[${project}] ${file} › ${chain}`;
        if (mode === "executed") {
          if (executed) cases.push(key);
        } else if (mode === "active") {
          if (expectedStatus !== "skipped") cases.push(key);
        } else {
          cases.push({ executed, expectedStatus, key, project, results });
        }
      }
    }
    for (const child of suite.suites ?? []) {
      walk(child, nextParents);
    }
  }
  for (const top of report.suites ?? []) {
    walk(top, []);
  }
  return cases;
}

export function verifyShardReceipt(report, expectedActiveKeys) {
  const total = count(report);
  assert.ok(total > 0, "shard contains no executed cases");

  const entries = extractCases(report, "all");
  for (const entry of entries) {
    if (!entry.executed) {
      assert.equal(
        entry.project,
        "real-stack",
        `unexpected unexecuted or skipped test in shard: ${entry.key}`,
      );
    }
  }

  const executedKeys = entries.filter((e) => e.executed).map((e) => e.key);
  assert.equal(
    new Set(executedKeys).size,
    executedKeys.length,
    "duplicate executed case IDs within shard receipt",
  );

  assert.ok(
    Array.isArray(expectedActiveKeys) && expectedActiveKeys.length > 0,
    "missing expected shard active case list from common shard plan",
  );
  assert.equal(
    new Set(expectedActiveKeys).size,
    expectedActiveKeys.length,
    "duplicate case IDs in expected shard active case list",
  );
  assert.deepEqual(
    [...executedKeys].sort(),
    [...expectedActiveKeys].sort(),
    "executed shard cases do not match expected shard case list",
  );
  return total;
}

export function verifyUnion(fullReport, shardReports) {
  assert.ok(Array.isArray(shardReports) && shardReports.length === 4, "expected 4 shard reports");
  const fullKeys = extractCases(fullReport, "all").map((e) => e.key);
  const fullActiveKeys = extractCases(fullReport, "active");
  assert.ok(fullKeys.length > 0, "empty full Playwright case list");
  assert.ok(fullActiveKeys.length > 0, "empty full active Playwright case list");
  assert.equal(new Set(fullKeys).size, fullKeys.length, "duplicate case IDs in full list");

  const shardKeyLists = [];
  const shardActiveLists = [];
  shardReports.forEach((shard, index) => {
    const keys = extractCases(shard, "all").map((e) => e.key);
    const active = extractCases(shard, "active");
    assert.ok(keys.length > 0, `shard ${index + 1}/4 has zero cases`);
    assert.ok(active.length > 0, `shard ${index + 1}/4 has zero active cases`);
    assert.equal(new Set(keys).size, keys.length, `duplicate case IDs within shard ${index + 1}/4`);
    shardKeyLists.push(keys);
    shardActiveLists.push(active);
  });

  const combined = shardKeyLists.flat();
  assert.equal(
    new Set(combined).size,
    combined.length,
    "duplicate case assigned across multiple shards",
  );
  assert.deepEqual(
    [...combined].sort(),
    [...fullKeys].sort(),
    "union of 4 shards does not equal full Playwright case list",
  );

  const combinedActive = shardActiveLists.flat();
  assert.equal(
    new Set(combinedActive).size,
    combinedActive.length,
    "duplicate active case assigned across multiple shards",
  );
  assert.deepEqual(
    [...combinedActive].sort(),
    [...fullActiveKeys].sort(),
    "union of 4 shard active lists does not equal full active Playwright case list",
  );

  return {
    shardActiveCounts: shardActiveLists.map((list) => list.length),
    shardCounts: shardKeyLists.map((list) => list.length),
    total: fullKeys.length,
    totalActive: fullActiveKeys.length,
  };
}

export function buildShardPlanFromReports(fullReport, shardReports, { gitHeadSha, weights }) {
  assert.match(String(gitHeadSha ?? ""), /^[0-9a-f]{40}$/, `invalid gitHeadSha: ${gitHeadSha}`);
  assert.match(
    String(weights ?? ""),
    VALID_SHARD_WEIGHTS,
    `missing or invalid PWTEST_SHARD_WEIGHTS: ${weights}`,
  );
  verifyUnion(fullReport, shardReports);

  const plan = {
    fullActiveKeys: extractCases(fullReport, "active"),
    fullKeys: extractCases(fullReport, "all").map((e) => e.key),
    gitHeadSha,
    schemaVersion: 1,
    shardCount: 4,
    shards: Object.fromEntries(
      SHARD_SPECS.map((spec, index) => [
        spec,
        {
          activeKeys: extractCases(shardReports[index], "active"),
          allKeys: extractCases(shardReports[index], "all").map((e) => e.key),
        },
      ]),
    ),
    weights,
  };
  verifyShardPlan(plan, { expectedGitHeadSha: gitHeadSha, expectedWeights: weights });
  return plan;
}

export function verifyShardPlan(
  shardPlan,
  { expectedGitHeadSha = null, expectedWeights = null } = {},
) {
  assert.ok(shardPlan && typeof shardPlan === "object", "missing shard plan");
  assert.equal(shardPlan.schemaVersion, 1, "unsupported shardPlan schemaVersion");
  assert.equal(shardPlan.shardCount, 4, "expected shardCount === 4 in shardPlan");
  assert.match(String(shardPlan.gitHeadSha ?? ""), /^[0-9a-f]{40}$/, "invalid shardPlan.gitHeadSha");
  assert.match(
    String(shardPlan.weights ?? ""),
    VALID_SHARD_WEIGHTS,
    `invalid shardPlan.weights: ${shardPlan.weights}`,
  );

  if (expectedGitHeadSha !== null) {
    assert.equal(
      shardPlan.gitHeadSha,
      expectedGitHeadSha,
      `shardPlan gitHeadSha mismatch: expected ${expectedGitHeadSha}, got ${shardPlan.gitHeadSha}`,
    );
  }
  if (expectedWeights !== null) {
    assert.match(
      String(expectedWeights),
      VALID_SHARD_WEIGHTS,
      `missing or invalid expected PWTEST_SHARD_WEIGHTS: ${expectedWeights}`,
    );
    assert.equal(
      shardPlan.weights,
      expectedWeights,
      `shard weights mismatch against common plan: expected ${shardPlan.weights}, got ${expectedWeights}`,
    );
  }

  assert.ok(
    Array.isArray(shardPlan.fullKeys) && shardPlan.fullKeys.length > 0,
    "empty shardPlan.fullKeys",
  );
  assert.equal(
    new Set(shardPlan.fullKeys).size,
    shardPlan.fullKeys.length,
    "duplicate case IDs in shardPlan.fullKeys",
  );
  assert.ok(
    Array.isArray(shardPlan.fullActiveKeys) && shardPlan.fullActiveKeys.length > 0,
    "empty shardPlan.fullActiveKeys",
  );
  assert.equal(
    new Set(shardPlan.fullActiveKeys).size,
    shardPlan.fullActiveKeys.length,
    "duplicate case IDs in shardPlan.fullActiveKeys",
  );

  const fullKeySet = new Set(shardPlan.fullKeys);
  for (const activeKey of shardPlan.fullActiveKeys) {
    assert.ok(fullKeySet.has(activeKey), `active case missing from fullKeys: ${activeKey}`);
  }

  assert.ok(shardPlan.shards && typeof shardPlan.shards === "object", "missing shardPlan.shards");
  assert.deepEqual(
    Object.keys(shardPlan.shards).sort(),
    [...SHARD_SPECS],
    "shardPlan.shards must contain exact keys 1/4..4/4",
  );

  const combinedAll = [];
  const combinedActive = [];
  for (const spec of SHARD_SPECS) {
    const entry = shardPlan.shards[spec];
    assert.ok(entry && typeof entry === "object", `missing shard entry ${spec}`);
    assert.ok(
      Array.isArray(entry.allKeys) && entry.allKeys.length > 0,
      `shard ${spec} has zero total cases in plan`,
    );
    assert.ok(
      Array.isArray(entry.activeKeys) && entry.activeKeys.length > 0,
      `shard ${spec} has zero active cases in plan`,
    );
    assert.equal(
      new Set(entry.allKeys).size,
      entry.allKeys.length,
      `duplicate case IDs within planned shard ${spec}`,
    );
    assert.equal(
      new Set(entry.activeKeys).size,
      entry.activeKeys.length,
      `duplicate active case IDs within planned shard ${spec}`,
    );
    const shardAllSet = new Set(entry.allKeys);
    for (const key of entry.activeKeys) {
      assert.ok(shardAllSet.has(key), `planned active case not in shard ${spec} allKeys: ${key}`);
    }
    combinedAll.push(...entry.allKeys);
    combinedActive.push(...entry.activeKeys);
  }

  assert.equal(
    new Set(combinedAll).size,
    combinedAll.length,
    "duplicate case assigned across multiple shards in plan",
  );
  assert.deepEqual(
    [...combinedAll].sort(),
    [...shardPlan.fullKeys].sort(),
    "union of 4 planned shards does not equal full case list",
  );

  assert.equal(
    new Set(combinedActive).size,
    combinedActive.length,
    "duplicate active case assigned across multiple shards in plan",
  );
  assert.deepEqual(
    [...combinedActive].sort(),
    [...shardPlan.fullActiveKeys].sort(),
    "union of 4 planned shard active lists does not equal full active case list",
  );

  return {
    shardActiveCounts: SHARD_SPECS.map((spec) => shardPlan.shards[spec].activeKeys.length),
    shardCounts: SHARD_SPECS.map((spec) => shardPlan.shards[spec].allKeys.length),
    total: shardPlan.fullKeys.length,
    totalActive: shardPlan.fullActiveKeys.length,
  };
}

export function generateShardPlan({ root = process.cwd(), env = process.env } = {}) {
  const absRoot = resolve(root);
  const weights = String(env.PWTEST_SHARD_WEIGHTS ?? "");
  assert.match(
    weights,
    VALID_SHARD_WEIGHTS,
    `missing or invalid PWTEST_SHARD_WEIGHTS when generating shard plan: ${weights}`,
  );
  const gitHeadSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: absRoot,
    encoding: "utf8",
    env: cleanGitEnv(env),
  }).trim();
  assert.match(gitHeadSha, /^[0-9a-f]{40}$/, "expected 40-hex git HEAD SHA");

  const temp = mkdtempSync(join(tmpdir(), "pw-shard-plan-"));
  try {
    const runList = (extraArgs, outName) => {
      const jsonFile = join(temp, outName);
      execFileSync("pnpm", ["exec", "playwright", "test", "--list", ...extraArgs, "--reporter=json"], {
        cwd: absRoot,
        env: {
          ...env,
          PLAYWRIGHT_JSON_OUTPUT_FILE: jsonFile,
          PWTEST_SHARD_WEIGHTS: weights,
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      return JSON.parse(readFileSync(jsonFile, "utf8"));
    };

    const fullReport = runList([], "full.json");
    const shardReports = SHARD_SPECS.map((spec, idx) =>
      runList([`--shard=${spec}`], `shard-${idx + 1}.json`),
    );
    return buildShardPlanFromReports(fullReport, shardReports, { gitHeadSha, weights });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function resolveShardPlanPath(env = process.env) {
  if (env.PLAYWRIGHT_SHARD_PLAN) return resolve(env.PLAYWRIGHT_SHARD_PLAN);
  if (env.BUNDLE_DIR) return join(resolve(env.BUNDLE_DIR), "shard-plan.json");
  if (env.RUNNER_TEMP) return join(resolve(env.RUNNER_TEMP), "e2e-web-bundle", "shard-plan.json");
  assert.fail(
    "missing PLAYWRIGHT_SHARD_PLAN (or BUNDLE_DIR / RUNNER_TEMP) pointing to common shard-plan.json",
  );
}

export function verifyShardFromEnv(env = process.env) {
  assert.ok(env.RECEIPT, "missing RECEIPT path");
  const receiptPath = resolve(env.RECEIPT);
  assert.ok(existsSync(receiptPath), `missing shard receipt file: ${receiptPath}`);
  const receiptStat = lstatSync(receiptPath);
  assert.ok(receiptStat.isFile() && !receiptStat.isSymbolicLink(), "invalid shard receipt file");

  const shardSpec = String(env.PLAYWRIGHT_SHARD ?? "");
  assert.match(shardSpec, VALID_SHARD_SPEC, `missing or invalid PLAYWRIGHT_SHARD: ${shardSpec}`);

  const weights = String(env.PWTEST_SHARD_WEIGHTS ?? "");
  assert.match(
    weights,
    VALID_SHARD_WEIGHTS,
    `missing or invalid PWTEST_SHARD_WEIGHTS: ${weights}`,
  );

  const planPath = resolveShardPlanPath(env);
  assert.ok(existsSync(planPath), `missing common shard plan file: ${planPath}`);
  const planStat = lstatSync(planPath);
  assert.ok(planStat.isFile() && !planStat.isSymbolicLink(), `invalid shard plan file: ${planPath}`);

  const manifestPath = join(dirname(planPath), "manifest.json");
  if (existsSync(manifestPath)) {
    const manifestStat = lstatSync(manifestPath);
    assert.ok(manifestStat.isFile() && !manifestStat.isSymbolicLink(), "invalid bundle manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(planStat.size, manifest.shardPlanSize, "shard-plan.json byte size mismatch");
    assert.equal(
      sha256Bytes(planPath),
      manifest.shardPlanSha256,
      "shard-plan.json SHA-256 digest mismatch against bundle manifest",
    );
  }

  const shardPlan = JSON.parse(readFileSync(planPath, "utf8"));
  verifyShardPlan(shardPlan, { expectedWeights: weights });

  const report = JSON.parse(readFileSync(receiptPath, "utf8"));
  const expectedActive = shardPlan.shards[shardSpec].activeKeys;
  return {
    shardSpec,
    total: verifyShardReceipt(report, expectedActive),
    weights: shardPlan.weights,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { shardSpec, total, weights } = verifyShardFromEnv(process.env);
  console.log(
    `Executed Playwright cases: ${total} (verified against common plan shard ${shardSpec}, weights=${weights})`,
  );
}
