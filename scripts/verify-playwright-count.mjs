import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const EXECUTED_STATUSES = new Set(["passed", "failed", "timedOut"]);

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

export function verifyShardReceipt(report, expectedActiveKeys = null) {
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

  if (expectedActiveKeys !== null) {
    assert.deepEqual(
      [...executedKeys].sort(),
      [...expectedActiveKeys].sort(),
      "executed shard cases do not match expected shard case list",
    );
  }
  return total;
}

export function verifyUnion(fullReport, shardReports) {
  assert.ok(Array.isArray(shardReports) && shardReports.length === 4, "expected 4 shard reports");
  const fullKeys = extractCases(fullReport, "all").map((e) => e.key);
  assert.ok(fullKeys.length > 0, "empty full Playwright case list");
  assert.equal(new Set(fullKeys).size, fullKeys.length, "duplicate case IDs in full list");

  const shardKeyLists = shardReports.map((shard, index) => {
    const keys = extractCases(shard, "all").map((e) => e.key);
    const active = extractCases(shard, "active");
    assert.ok(active.length > 0, `shard ${index + 1}/4 has zero active cases`);
    return keys;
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
  return {
    shardCounts: shardKeyLists.map((list) => list.length),
    total: fullKeys.length,
  };
}

function listExpectedShardActiveCases(shardSpec) {
  assert.match(shardSpec, /^[1-4]\/4$/, `invalid PLAYWRIGHT_SHARD: ${shardSpec}`);
  const temp = mkdtempSync(join(tmpdir(), "pw-shard-expect-"));
  const listFile = join(temp, "expected.json");
  try {
    execFileSync(
      "pnpm",
      ["exec", "playwright", "test", "--list", `--shard=${shardSpec}`, "--reporter=json"],
      {
        env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: listFile },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    return extractCases(JSON.parse(readFileSync(listFile, "utf8")), "active");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = JSON.parse(readFileSync(process.env.RECEIPT, "utf8"));
  const expected = process.env.PLAYWRIGHT_SHARD
    ? listExpectedShardActiveCases(process.env.PLAYWRIGHT_SHARD)
    : null;
  const total = verifyShardReceipt(report, expected);
  console.log("Executed Playwright cases:", total);
}
