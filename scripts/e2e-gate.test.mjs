import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { checkHistory, verifyShards, recordAttempt, verifyApproval } from "./e2e-gate.mjs";
import "./e2e-web-bundle.test.mjs";
const shard = (i) => ({
  name: "e2e (" + i + "/4)",
  conclusion: "success",
  steps: [
    { name: "Build shared + web (e2e 产物)", conclusion: "success" },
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
  jobs.get("e2e (1/4)").steps[1].conclusion = "skipped";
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

test("history uses the full run set and inherits only within the current run", () => {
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
  core[2].steps.find((s) => s.name === "Test").conclusion = "success";
  const history = "actions/runs/1/attempts/1/jobs";
  // Both edited and labeled events use the same pull_request run API shape.
  {
    prior.event = current.event = "pull_request";
    prior.conclusion = "cancelled";
    api.set(history, []);
    run();
    api.set(history, [{ name: "queued shard", conclusion: "cancelled", steps: [] }]);
    run();
  }
  prior.conclusion = "failure";
  api.set(history, []);
  assert.throws(run, /missing attempt/);
  api.set(history, [{ name: "failed job", conclusion: "failure", steps: [] }]);
  assert.throws(run, /unclassified failure in failed job/);
  prior.conclusion = "cancelled";
  api.get("issues/2/timeline").length = 0;
  api.set(history, [{ ...failed, conclusion: "cancelled" }]);
  assert.throws(run, /approval/);
  const duringUpload = { name: "Upload Playwright artifacts on failure", conclusion: "failure" };
  api.set(history, [{ ...failed, steps: [...failed.steps, duringUpload] }]);
  assert.throws(run, /approval/);
  api.set(history, [{ ...failed, steps: [{ ...duringUpload,
    name: "Build oasdiff/oasdiff-action/breaking@" + "a".repeat(40) }] }]);
  run();
  // A runner setup failure may cancel later steps without ever starting a test.
  api.set(history, [{ ...failed, steps: [
    { name: "Install", conclusion: "failure" }, { name: "Test", conclusion: "cancelled" },
  ] }]);
  run();
  const contractLabel = { name: "engine-contract-breaking-approved" };
  api.get("pulls/2").labels.push(contractLabel);
  api.set(history, [{ ...failed, steps: [{ ...failed.steps[0], name: "oasdiff engine contract breaking" }] }]);
  assert.throws(run, /approval/);
  api.get("issues/2/timeline").push({ event: "labeled", label: contractLabel, created_at: "2026-01-01T00:01:00Z" });
  run();
  // A concurrent push cannot hide a completed leaf failure; the draining aggregate is immaterial.
  prior.status = "in_progress";
  prior.event = "push";
  api.set(history, [{ ...failed, status: "completed" }, { name: "e2e", status: "in_progress" }]);
  assert.throws(run, /approval/);
  api.set(history, [{ ...shard(1), status: "completed" }, { name: "e2e", status: "in_progress" }]);
  run();
  prior.status = "completed";
  prior.run_attempt = 2;
  api.set(history, []);
  api.set("actions/runs/1/attempts/1", { status: "completed", conclusion: "cancelled" });
  api.set("actions/runs/1/attempts/2/jobs", [shard(3)]);
  run();
  api.get("actions/runs/1/attempts/1").conclusion = "failure";
  assert.throws(run, /missing attempt/);
  prior.run_attempt = 1;
  api.delete("actions/runs/1/attempts/1/jobs");
  assert.throws(run, /API unavailable/);
});

test("PR #281 cancelled matrix and classification guard do not require rerun approval", () => {
  const [prior, current] = JSON.parse(readFileSync(
    new URL("./fixtures/pr-281-e2e-history.json", import.meta.url), "utf8",
  ));
  const label = { name: "ci-test-rerun-approved" };
  const sha = current.run.head_sha;
  const pr = { head: { sha }, labels: [] };
  const timeline = [];
  const api = new Map([
    ["actions/runs/" + current.run.id, current.run],
    ["actions/workflows/" + current.run.workflow_id + "/runs?head_sha=" + sha, [current.run, prior.run]],
    ...[current, prior].map(({ run, jobs }) => ["actions/runs/" + run.id + "/attempts/1/jobs", jobs]),
    ["pulls/281", pr],
    ["issues/281/timeline", timeline],
  ]);
  const replay = () => checkHistory((path) => {
    assert.ok(api.has(path), "missing API receipt: " + path);
    return api.get(path);
  }, {
    HEAD_SHA: sha, GITHUB_RUN_ID: current.run.id, GITHUB_RUN_ATTEMPT: current.run.run_attempt,
    PR_NUMBER: "281", CLASSIFY_RESULT: "success", DOCS_ONLY: "false", WEB_E2E_NEEDED: "true",
    CONTRACT_CHANGED: "false", SHARD_RESULT: "success",
  });
  replay();

  const classifier = prior.jobs.find(job => job.name === "classify changes");
  delete classifier.steps;
  assert.throws(replay, /missing historical steps/);
  classifier.steps = [{ name: "Classify candidate changes", started_at: null, conclusion: null }];
  replay();
  classifier.steps[0].conclusion = "skipped";
  replay();
  classifier.conclusion = "success"; // guard can also fail because classifier outputs are invalid
  assert.throws(replay, /approval requires/);
  classifier.conclusion = "cancelled";
  classifier.steps[0].conclusion = "cancelled";
  classifier.steps[0].started_at = "2026-11-29T21:25:37Z";
  assert.throws(replay, /approval requires/);
  classifier.steps[0].conclusion = "skipped";
  classifier.steps[0].started_at = null;

  // A real test failure in the very same cancelled attempt still requires approval.
  const shard = structuredClone(current.jobs.find(job => job.name === "e2e (1/4)"));
  shard.conclusion = "failure";
  const testStep = shard.steps.find(step => step.name === "Run Playwright shard 1/4");
  testStep.conclusion = "failure";
  prior.jobs.push(shard);
  assert.throws(replay, /approval requires/);
  pr.labels.push(label);
  timeline.push({ label, event: "labeled", created_at: testStep.started_at });
  assert.throws(replay, /approval requires/);

  prior.jobs.pop();
  // Same cancellation followed by a full rerun inside one run.
  current.run.run_attempt = 2;
  api.set("actions/workflows/" + current.run.workflow_id + "/runs?head_sha=" + sha, [current.run]);
  api.set("actions/runs/" + current.run.id + "/attempts/1/jobs", prior.jobs);
  api.set("actions/runs/" + current.run.id + "/attempts/2/jobs", current.jobs);
  replay();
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

test("every workflow step has a historical failure classification", async () => {
  const { classifyStep } = await import("./e2e-gate.mjs");
  const source = execFileSync("/usr/bin/python3", ["-c", [
    "import json, yaml",
    "doc = yaml.load(open('.github/workflows/ci.yml'), Loader=yaml.BaseLoader)",
    "print(json.dumps([s.get('name') or 'Run ' + s['uses'] for j in doc['jobs'].values() for s in j['steps']]))",
  ].join("\n")], { encoding: "utf8" });
  for (const name of JSON.parse(source)) {
    assert.ok(classifyStep(name.replace("${{ matrix.shard }}", "1")), name);
  }
  assert.equal(classifyStep("Build oasdiff/oasdiff-action/breaking@" + "a".repeat(40)), "setup");
  assert.equal(classifyStep("Upload Playwright artifacts on failure"), "setup");
  assert.equal(classifyStep("Unregistered step"), undefined);
});

test("PR #285 classifier cancelled before its classification step does not require rerun approval", () => {
  // Real receipts: a body edit right after the push started a second run that
  // cancelled the first while `classify changes` was still checking out; the
  // build guard then failed on the cancelled classifier output.
  const [prior, current] = JSON.parse(readFileSync(
    new URL("./fixtures/pr-285-e2e-history.json", import.meta.url), "utf8",
  ));
  const sha = current.run.head_sha;
  const pr = { head: { sha }, labels: [] };
  const timeline = [];
  const api = new Map([
    ["actions/runs/" + current.run.id, current.run],
    ["actions/workflows/" + current.run.workflow_id + "/runs?head_sha=" + sha, [current.run, prior.run]],
    ...[current, prior].map(({ run, jobs }) => ["actions/runs/" + run.id + "/attempts/1/jobs", jobs]),
    ["pulls/285", pr],
    ["issues/285/timeline", timeline],
  ]);
  const replay = () => checkHistory((path) => {
    assert.ok(api.has(path), "missing API receipt: " + path);
    return api.get(path);
  }, {
    HEAD_SHA: sha, GITHUB_RUN_ID: current.run.id, GITHUB_RUN_ATTEMPT: current.run.run_attempt,
    PR_NUMBER: "285", CLASSIFY_RESULT: "success", DOCS_ONLY: "false", WEB_E2E_NEEDED: "true",
    CONTRACT_CHANGED: "false", SHARD_RESULT: "success",
  });

  const classifier = prior.jobs.find((job) => job.name === "classify changes");
  const classifyStep = classifier.steps.find((step) => step.name === "Classify candidate changes");
  const guardJob = prior.jobs.find((job) => job.name === "build · test · contract");
  const guard = guardJob.steps.find((step) => step.name === "Fail closed when change classification did not succeed");
  assert.equal(classifier.conclusion, "cancelled");
  assert.ok(classifier.steps.some((step) => step.started_at && step.name !== "Classify candidate changes"));
  assert.equal(classifyStep.conclusion, "skipped");
  assert.equal(guard.conclusion, "failure");
  replay();

  // Once the classification step itself started, the guard failure still needs approval.
  classifyStep.conclusion = "cancelled";
  assert.throws(replay, /approval requires/);
  classifyStep.conclusion = "skipped";
  // A classifier that completed is not an exemption either.
  classifier.conclusion = "success";
  assert.throws(replay, /approval requires/);
  classifier.conclusion = "cancelled";
  replay();
});

test("verifyShards enforces build web (e2e) producer and per-shard bundle digest verification", () => {
  const bundleJob = () => ({
    name: "build web (e2e)",
    conclusion: "success",
    steps: [{ name: "Build shared + web (e2e 产物)", conclusion: "success" }],
  });
  const bundleShard = (i) => ({
    name: "e2e (" + i + "/4)",
    conclusion: "success",
    steps: [
      { name: "Verify web e2e bundle", conclusion: "success" },
      { name: "Run Playwright shard " + i + "/4", conclusion: "success" },
      { name: "Verify nonempty shard", conclusion: "success" },
    ],
  });

  const jobs = new Map();
  recordAttempt(jobs, [bundleJob(), ...[1, 2, 3, 4].map(bundleShard)]);
  verifyShards("success", "true", "success", jobs);

  // Missing Verify web e2e bundle on any shard fails closed.
  jobs.get("e2e (2/4)").steps[0].conclusion = "skipped";
  assert.throws(() => verifyShards("success", "true", "success", jobs), /Verify web e2e bundle/);
  jobs.get("e2e (2/4)").steps[0].conclusion = "success";

  // Unsuccessful build web (e2e) fails closed.
  jobs.get("build web (e2e)").conclusion = "failure";
  assert.throws(() => verifyShards("success", "true", "success", jobs), /build web \(e2e\)/);
  jobs.get("build web (e2e)").conclusion = "success";

  // Removing build web (e2e) while shards have no local build step also fails closed.
  jobs.delete("build web (e2e)");
  assert.throws(() => verifyShards("success", "true", "success", jobs), /Build shared \+ web/);

  // When web_e2e_needed is false, build web (e2e) must also be skipped.
  const skippedJobs = new Map();
  recordAttempt(skippedJobs, [{ name: "build web (e2e)", conclusion: "failure", steps: [] }]);
  assert.throws(() => verifyShards("success", "false", "skipped", skippedJobs));
  skippedJobs.get("build web (e2e)").conclusion = "skipped";
  verifyShards("success", "false", "skipped", skippedJobs);
});

test("verifyShardReceipt and verifyUnion reject unexpected skips, missing cases, and duplicates", async () => {
  const { verifyShardReceipt, verifyUnion } = await import("./verify-playwright-count.mjs");
  const makeReport = (entries) => ({
    suites: [
      {
        title: "sample.spec.ts",
        specs: entries.map(([title, projectName, expectedStatus, statuses]) => ({
          file: "sample.spec.ts",
          title,
          tests: [
            {
              expectedStatus,
              projectName,
              results: statuses.map((status) => ({ status })),
            },
          ],
        })),
      },
    ],
  });

  const valid = makeReport([
    ["case A", "desktop", "passed", ["passed"]],
    ["smoke", "real-stack", "skipped", ["skipped"]],
  ]);
  assert.equal(verifyShardReceipt(valid, ["[desktop] sample.spec.ts › case A"]), 1);
  assert.throws(
    () => verifyShardReceipt(valid, ["[desktop] sample.spec.ts › case A", "[desktop] sample.spec.ts › case B"]),
    /do not match expected/,
  );

  const unexpectedSkip = makeReport([["case A", "desktop", "skipped", ["skipped"]]]);
  assert.throws(() => verifyShardReceipt(unexpectedSkip), /shard contains no executed cases/);

  const partialDesktopSkip = makeReport([
    ["case A", "desktop", "passed", ["passed"]],
    ["case B", "desktop", "skipped", ["skipped"]],
  ]);
  assert.throws(() => verifyShardReceipt(partialDesktopSkip), /unexpected unexecuted or skipped test/);

  const full = makeReport([
    ["c1", "desktop", "passed", []],
    ["c2", "desktop", "passed", []],
    ["c3", "desktop", "passed", []],
    ["c4", "desktop", "passed", []],
  ]);
  const s1 = makeReport([["c1", "desktop", "passed", []]]);
  const s2 = makeReport([["c2", "desktop", "passed", []]]);
  const s3 = makeReport([["c3", "desktop", "passed", []]]);
  const s4 = makeReport([["c4", "desktop", "passed", []]]);
  assert.deepEqual(verifyUnion(full, [s1, s2, s3, s4]), { shardCounts: [1, 1, 1, 1], total: 4 });

  // Duplicate across shards
  assert.throws(() => verifyUnion(full, [s1, s1, s3, s4]), /duplicate case/);
  // Missing case
  const fullWith5 = makeReport([
    ["c1", "desktop", "passed", []],
    ["c2", "desktop", "passed", []],
    ["c3", "desktop", "passed", []],
    ["c4", "desktop", "passed", []],
    ["c5", "desktop", "passed", []],
  ]);
  assert.throws(() => verifyUnion(fullWith5, [s1, s2, s3, s4]), /union of 4 shards does not equal/);
});
