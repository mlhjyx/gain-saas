import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { pathToFileURL } from "node:url";
export function count(suite) {
  const executed = (suite.specs ?? [])
    .flatMap((spec) => spec.tests)
    .filter((test) =>
      test.results.some((result) => ["passed", "failed", "timedOut"].includes(result.status)),
    );
  return executed.length + (suite.suites ?? []).reduce((sum, child) => sum + count(child), 0);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const total = count(JSON.parse(readFileSync(process.env.RECEIPT, "utf8")));
  assert.ok(total > 0, "shard contains no executed cases");
  console.log("Executed Playwright cases:", total);
}
