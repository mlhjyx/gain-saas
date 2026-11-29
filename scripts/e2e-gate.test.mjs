import test from "node:test";
import assert from "node:assert/strict";
import { verifyShards, recordAttempt, verifyApproval } from "./e2e-gate.mjs";
const shard = (i) => ({
  name: "e2e (" + i + "/4)",
  conclusion: "success",
  steps: [
    { name: "Run Playwright shard " + i + "/4", conclusion: "success" },
    { name: "Verify nonempty shard", conclusion: "success" },
  ],
});
test("current run inherits untouched shards and rejects absent, incomplete, or duplicated receipts", () => {
  const jobs = new Map();
  recordAttempt(jobs, [1, 2, 3, 4].map(shard));
  recordAttempt(jobs, [shard(3)]);
  verifyShards("success", "true", "success", jobs);
  for (const result of ["cancelled", "timed_out", "skipped", ""])
    assert.throws(() => verifyShards("success", "true", result, jobs));
  for (const scope of ["", "TRUE", "0"])
    assert.throws(() => verifyShards("success", scope, "success", jobs));
  assert.throws(() => verifyShards("failure", "false", "skipped", jobs));
  verifyShards("success", "false", "skipped", new Map());
  jobs.get("e2e (1/4)").steps[0].conclusion = "skipped";
  assert.throws(() => verifyShards("success", "true", "success", jobs));
  jobs.delete("e2e (1/4)");
  assert.throws(() => verifyShards("success", "true", "success", jobs));
  assert.throws(() => recordAttempt(jobs, [shard(1), shard(1)]));
});
test("label must still exist on the candidate and postdate last failure", () => {
  const label = { name: "ci-test-rerun-approved" };
  const pr = { head: { sha: "head" }, labels: [label] };
  const events = [{ event: "labeled", label, created_at: "2026-01-02T00:00:00Z" }];
  const time = Date.parse(events[0].created_at);
  verifyApproval(pr, events, "head", time - 1);
  assert.throws(() => verifyApproval(pr, events, "head", time));
  assert.throws(() => verifyApproval({ ...pr, labels: [] }, events, "head", time - 1));
  assert.throws(() => verifyApproval(pr, events, "other", time - 1));
});

test("history uses the full run set and inherits only within the current run", async () => {
  const { checkHistory } = await import("./e2e-gate.mjs");
  const job = (name, steps) => ({
    name,
    conclusion: "success",
    steps: steps.map((name) => ({ name, conclusion: "success" })),
  });
  const core = [
    job("classify changes", ["Classify candidate changes"]),
    job("secret scan", ["Load committed scanning policy", "Gitleaks"]),
    job("build · test · contract", [
      "Fail closed when change classification did not succeed",
      "Workflow topology",
      "CI governance tests",
      "Action pins (40-hex SHA)",
      "Engine call surface",
      "Engine contract pin（offline）",
      "Engine client types must match the pinned contract",
      "Compare producer pin against event base",
      "Compare candidate gates with event base",
      "Zero-jargon terminology lint",
      "Date format lint",
      "Prisma generate (server client)",
      "Build (shared → ops-pg → engine-client → server → web)",
      "Web typecheck",
      "Test",
    ]),
  ];
  const current = {
    id: 4,
    path: ".github/workflows/ci.yml",
    workflow_id: 7,
    head_sha: "head",
    run_attempt: 2,
  };
  const prior = { ...current, id: 1, run_attempt: 1, status: "completed" };
  const failed = {
    name: "e2e (1/4)",
    conclusion: "failure",
    steps: [
      {
        name: "Run Playwright shard 1/4",
        conclusion: "failure",
        completed_at: "2026-01-01T00:00:00Z",
      },
    ],
  };
  const label = { name: "ci-test-rerun-approved" };
  const api = new Map([
    ["actions/runs/4", current],
    ["actions/workflows/7/runs?head_sha=head", [current, prior]],
    ["actions/runs/4/attempts/1/jobs", [...core, ...[1, 2, 3].map(shard)]],
    ["actions/runs/4/attempts/2/jobs", [shard(4)]],
    ["actions/runs/1/attempts/1/jobs", [failed, shard(4)]],
    ["pulls/2", { head: { sha: "head" }, labels: [label] }],
    ["issues/2/timeline", []],
  ]);
  const env = {
    HEAD_SHA: "head",
    GITHUB_RUN_ID: "4",
    GITHUB_RUN_ATTEMPT: "2",
    PR_NUMBER: "2",
    DOCS_ONLY: "false",
    WEB_E2E_NEEDED: "true",
    CLASSIFY_RESULT: "success",
    SHARD_RESULT: "success",
    CONTRACT_CHANGED: "false",
  };
  const run = () =>
    checkHistory((path) => {
      assert.ok(api.has(path), "API unavailable");
      return api.get(path);
    }, env);
  assert.throws(run, /approval/);
  api
    .get("issues/2/timeline")
    .push({ event: "labeled", label, created_at: "2026-01-01T00:01:00Z" });
  run();
  api.get("actions/runs/4/attempts/2/jobs").pop();
  assert.throws(run, /missing attempt/);
  api.set("actions/runs/4/attempts/2/jobs", [{ name: "e2e", conclusion: null }]);
  assert.throws(run); // other run's successful fourth shard cannot fill this gap
  api.set("actions/runs/4/attempts/2/jobs", [shard(4)]);
  core[2].steps.find((s) => s.name === "Test").conclusion = "skipped";
  assert.throws(run, /missing successful Test/);
  api.delete("actions/runs/1/attempts/1/jobs");
  assert.throws(run, /API unavailable/);
});

test("Playwright report counts executed cases once across retries, excluding skipped cases", async () => {
  const { count } = await import("./verify-playwright-count.mjs");
  const suite = (statuses) => ({
    specs: [
      { tests: statuses.map((values) => ({ results: values.map((status) => ({ status })) })) },
    ],
  });
  assert.equal(count({ suites: [] }), 0);
  assert.equal(count({ suites: [suite([["skipped"]])] }), 0);
  assert.equal(count({ suites: [suite([["failed", "passed"], ["skipped"], ["passed"]])] }), 2);
});
