import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { checkHistory, verifyShards, recordAttempt, verifyApproval, isTimeoutAnnotationSet, createGitHubGetter } from "./e2e-gate.mjs";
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

// Real check-run annotations of the jobs the recorded histories cancelled (concurrency
// cancellations) and of a P8 rehearsal shard that exceeded its timeout-minutes.
const recordedAnnotations = JSON.parse(readFileSync(
  new URL("./fixtures/check-run-annotations.json", import.meta.url), "utf8",
));
const annotationRoutes = () => Object.entries(recordedAnnotations).map(
  ([id, annotations]) => ["check-runs/" + id + "/annotations", annotations],
);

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
  const [buildStep, testStep] = jobs.get("e2e (1/4)").steps;
  buildStep.conclusion = "skipped";
  assert.throws(() => verifyShards("success", "true", "success", jobs));
  buildStep.conclusion = "success";
  testStep.conclusion = "skipped";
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
      "SaaS outreach and identity entry points",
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
  const entryStep = core.find((j) => j.name === "build · test · contract").steps.pop();
  assert.throws(run, /missing successful SaaS outreach and identity entry points/);
  core.find((j) => j.name === "build · test · contract").steps.push(entryStep);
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
  // Keep the captured cancellation and supply the new receipt for the current build.
  current.jobs.find((job) => job.name === "build · test · contract").steps.push({
    name: "SaaS outreach and identity entry points",
    conclusion: "success",
  });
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
    ...annotationRoutes(),
  ]);
  const replay = () => checkHistory((path, key) => {
    if (path.endsWith("/annotations")) assert.equal(key, "annotations");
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
  // Replay the historical cancellation with today's successful candidate build receipts.
  current.jobs.find((job) => job.name === "build · test · contract").steps.push({
    name: "SaaS outreach and identity entry points",
    conclusion: "success",
  });
  const sha = current.run.head_sha;
  const pr = { head: { sha }, labels: [] };
  const timeline = [];
  const api = new Map([
    ["actions/runs/" + current.run.id, current.run],
    ["actions/workflows/" + current.run.workflow_id + "/runs?head_sha=" + sha, [current.run, prior.run]],
    ...[current, prior].map(({ run, jobs }) => ["actions/runs/" + run.id + "/attempts/1/jobs", jobs]),
    ["pulls/285", pr],
    ["issues/285/timeline", timeline],
    ...annotationRoutes(),
  ]);
  const replay = () => checkHistory((path, key) => {
    if (path.endsWith("/annotations")) assert.equal(key, "annotations");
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
    steps: [
      { name: "Build shared + web (e2e 产物)", conclusion: "success" },
      { name: "Upload web e2e bundle", conclusion: "success" },
    ],
  });
  const bundleShard = (i) => ({
    name: "e2e (" + i + "/4)",
    conclusion: "success",
    steps: [
      { name: "Download web e2e bundle", conclusion: "success" },
      { name: "Verify web e2e bundle", conclusion: "success" },
      { name: "Run Playwright shard " + i + "/4", conclusion: "success" },
      { name: "Verify nonempty shard", conclusion: "success" },
    ],
  });

  const jobs = new Map();
  recordAttempt(jobs, [bundleJob(), ...[1, 2, 3, 4].map(bundleShard)]);
  verifyShards("success", "true", "success", jobs);

  // Missing Verify web e2e bundle or Download web e2e bundle on any shard fails closed.
  jobs.get("e2e (2/4)").steps[1].conclusion = "skipped";
  assert.throws(() => verifyShards("success", "true", "success", jobs), /Verify web e2e bundle/);
  jobs.get("e2e (2/4)").steps[1].conclusion = "success";

  jobs.get("e2e (3/4)").steps[0].conclusion = "skipped";
  assert.throws(() => verifyShards("success", "true", "success", jobs), /Download web e2e bundle/);
  jobs.get("e2e (3/4)").steps[0].conclusion = "success";

  // Missing or unsuccessful Upload web e2e bundle on producer fails closed.
  jobs.get("build web (e2e)").steps[1].conclusion = "skipped";
  assert.throws(() => verifyShards("success", "true", "success", jobs), /Upload web e2e bundle/);
  jobs.get("build web (e2e)").steps[1].conclusion = "success";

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

test("head checkHistory requires post-failure rerun approval when Verify web e2e bundle failed in an earlier attempt", () => {
  const job = (name, steps) => ({
    name,
    conclusion: "success",
    steps: steps.map((stepName) => ({ name: stepName, conclusion: "success" })),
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
      "SaaS outreach and identity entry points",
    ]),
    job("build web (e2e)", ["Build shared + web (e2e 产物)", "Upload web e2e bundle"]),
  ];
  const bundleShard = (i) =>
    job("e2e (" + i + "/4)", [
      "Download web e2e bundle",
      "Verify web e2e bundle",
      "Run Playwright shard " + i + "/4",
      "Verify nonempty shard",
    ]);

  const failedShard2 = {
    name: "e2e (2/4)",
    conclusion: "failure",
    steps: [
      { name: "Download web e2e bundle", conclusion: "success" },
      {
        name: "Verify web e2e bundle",
        conclusion: "failure",
        completed_at: "2026-11-30T07:00:00Z",
      },
      { name: "Run Playwright shard 2/4", conclusion: "skipped" },
      { name: "Verify nonempty shard", conclusion: "skipped" },
    ],
  };

  const current = {
    id: 50,
    path: ".github/workflows/ci.yml",
    workflow_id: 7,
    head_sha: "head-5b",
    run_attempt: 2,
  };
  const label = { name: "ci-test-rerun-approved" };
  const pr = { head: { sha: "head-5b" }, labels: [] };
  const timeline = [];
  const api = new Map([
    ["actions/runs/50", current],
    ["actions/workflows/7/runs?head_sha=head-5b", [current]],
    [
      "actions/runs/50/attempts/1/jobs",
      [...core, bundleShard(1), failedShard2, bundleShard(3), bundleShard(4)],
    ],
    ["actions/runs/50/attempts/2/jobs", [bundleShard(2)]],
    ["pulls/291", pr],
    ["issues/291/timeline", timeline],
  ]);
  const env = {
    HEAD_SHA: "head-5b",
    GITHUB_RUN_ID: "50",
    GITHUB_RUN_ATTEMPT: "2",
    PR_NUMBER: "291",
    DOCS_ONLY: "false",
    WEB_E2E_NEEDED: "true",
    CLASSIFY_RESULT: "success",
    SHARD_RESULT: "success",
    CONTRACT_CHANGED: "false",
  };
  const run = () =>
    checkHistory((path) => {
      assert.ok(api.has(path), "API unavailable: " + path);
      return api.get(path);
    }, env);

  // Without approval label, rerun fails closed requiring approval (not unclassified failure).
  assert.throws(run, /approval requires ci-test-rerun-approved strictly after the last failure/);

  // Label timestamp at or before failure still fails closed.
  pr.labels.push(label);
  timeline.push({ event: "labeled", label, created_at: "2026-11-30T07:00:00Z" });
  assert.throws(run, /approval requires ci-test-rerun-approved strictly after the last failure/);

  // Post-failure label allows recovery on head script.
  timeline.push({ event: "labeled", label, created_at: "2026-11-30T07:01:00Z" });
  run();
});

test("run 46379014073 fixture: aggregate Verify e2e shard plan union first-failure requires post-failure rerun approval while preserving derived gate exclusion and shard-2 control", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/pr-291-run-46379014073.json", import.meta.url), "utf8"),
  );
  const sha = fixture.run.head_sha;
  const label = { name: "ci-test-rerun-approved" };

  // Normalize build · test · contract governance rejection to success so we isolate R2-01 vs control.
  const makeNormalizedAttempt1Jobs = () => {
    const jobs = structuredClone(fixture.jobs);
    const buildJob = jobs.find((j) => j.name === "build · test · contract");
    // The recorded run predates the outreach/identity entry-point step that #293 added to
    // build · test · contract; record it as executed so the fixture matches the current workflow.
    if (!buildJob.steps.some((step) => step.name === "SaaS outreach and identity entry points")) {
      const testStep = buildJob.steps.findIndex((step) => step.name === "Test");
      buildJob.steps.splice(testStep + 1, 0, {
        name: "SaaS outreach and identity entry points",
        status: "completed",
        conclusion: "success",
        started_at: "2026-11-30T08:15:00Z",
        completed_at: "2026-11-30T08:15:11Z",
      });
    }
    buildJob.conclusion = "success";
    for (const step of buildJob.steps) {
      if (
        step.name === "Compare candidate gates with event base" ||
        (step.conclusion === "skipped" &&
          ![
            "Docs-only fast path（无代码/合同变化）",
            "Resolve breaking approval",
            "oasdiff engine contract breaking",
          ].includes(step.name))
      ) {
        step.conclusion = "success";
        step.started_at ??= "2026-11-30T08:08:25Z";
        step.completed_at ??= "2026-11-30T08:08:26Z";
      }
    }
    return jobs;
  };

  // Scenario A (R2-01): Attempt 1 only fails e2e's "Verify e2e shard plan union" at 08:20:16Z;
  // Attempt 2 reruns only the aggregate e2e job and inherits Attempt 1's green leaves.
  {
    const att1Jobs = makeNormalizedAttempt1Jobs();
    const att1E2e = att1Jobs.find((j) => j.name === "e2e");
    att1E2e.conclusion = "failure";
    const gateStep = att1E2e.steps.find((s) => s.name === "Verify e2e gate result");
    gateStep.conclusion = "success";
    const unionStep = att1E2e.steps.find((s) => s.name === "Verify e2e shard plan union");
    assert.equal(unionStep.started_at, "2026-11-30T08:20:16Z");
    assert.equal(unionStep.completed_at, "2026-11-30T08:20:16Z");
    unionStep.conclusion = "failure";

    const currentRun = { ...fixture.run, run_attempt: 2, status: "in_progress", conclusion: null };
    const att2E2e = {
      id: 141719999999,
      name: "e2e",
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Verify e2e gate result", status: "in_progress", conclusion: null }],
    };
    const pr = { head: { sha }, labels: [] };
    const timeline = [];
    const api = new Map([
      ["actions/runs/" + currentRun.id, currentRun],
      ["actions/workflows/" + currentRun.workflow_id + "/runs?head_sha=" + sha, [currentRun]],
      ["actions/runs/" + currentRun.id + "/attempts/1/jobs", att1Jobs],
      ["actions/runs/" + currentRun.id + "/attempts/2/jobs", [att2E2e]],
      ["pulls/291", pr],
      ["issues/291/timeline", timeline],
    ]);
    const replay = () =>
      checkHistory(
        (path) => {
          assert.ok(api.has(path), "missing API receipt: " + path);
          return api.get(path);
        },
        {
          HEAD_SHA: sha,
          GITHUB_RUN_ID: String(currentRun.id),
          GITHUB_RUN_ATTEMPT: "2",
          PR_NUMBER: "291",
          CLASSIFY_RESULT: "success",
          DOCS_ONLY: "false",
          WEB_E2E_NEEDED: "true",
          CONTRACT_CHANGED: "false",
          SHARD_RESULT: "success",
        },
      );

    // 1. No label -> rejected.
    assert.throws(
      replay,
      /approval requires ci-test-rerun-approved strictly after the last failure/,
    );

    // 2. Label earlier than failure (08:20:15Z < 08:20:16Z) -> rejected.
    pr.labels.push(label);
    timeline.push({ event: "labeled", label, created_at: "2026-11-30T08:20:15Z" });
    assert.throws(
      replay,
      /approval requires ci-test-rerun-approved strictly after the last failure/,
    );

    // 3. Label equal to failure timestamp (08:20:16Z == 08:20:16Z) -> rejected.
    timeline.push({ event: "labeled", label, created_at: "2026-11-30T08:20:16Z" });
    assert.throws(
      replay,
      /approval requires ci-test-rerun-approved strictly after the last failure/,
    );

    // 4. Label strictly after failure (08:20:17Z > 08:20:16Z) -> accepted.
    timeline.push({ event: "labeled", label, created_at: "2026-11-30T08:20:17Z" });
    replay();

    // 5. Derived aggregate failure exclusion: if unionStep succeeded and only derived
    // "Verify e2e gate result" failed (e.g. after a shard setup Download failure), no label is needed.
    pr.labels.length = 0;
    timeline.length = 0;
    unionStep.conclusion = "success";
    gateStep.conclusion = "failure";
    replay();

    // 6. (R3-01) The aggregate's own bundle download failed and the union check, which runs under
    // !cancelled(), only reported the missing input: the download is a registered setup failure,
    // so a full green rerun needs no label. Once the download succeeded, the same union failure
    // needs a late label again.
    const downloadStep = att1E2e.steps.find((s) => s.name === "Download web e2e bundle");
    assert.ok(downloadStep, "fixture aggregate must download the bundle");
    downloadStep.conclusion = "failure";
    unionStep.conclusion = "failure";
    replay();
    // (R4-01) The exemption needs one explicit, earlier download failure: a skipped, cancelled or
    // unknown download, a duplicate same-name receipt, or a download recorded after the union
    // check leaves the union failure counted.
    for (const conclusion of ["skipped", "cancelled", null]) {
      downloadStep.conclusion = conclusion;
      assert.throws(
        replay,
        /approval requires ci-test-rerun-approved strictly after the last failure/,
      );
    }
    downloadStep.conclusion = "failure";
    const duplicate = { ...downloadStep, conclusion: "success" };
    att1E2e.steps.splice(att1E2e.steps.indexOf(downloadStep), 0, duplicate);
    assert.throws(
      replay,
      /approval requires ci-test-rerun-approved strictly after the last failure/,
    );
    att1E2e.steps.splice(att1E2e.steps.indexOf(duplicate), 1);
    const downloadIndex = att1E2e.steps.indexOf(downloadStep);
    att1E2e.steps.splice(downloadIndex, 1);
    att1E2e.steps.splice(att1E2e.steps.indexOf(unionStep) + 1, 0, downloadStep);
    assert.throws(
      replay,
      /approval requires ci-test-rerun-approved strictly after the last failure/,
    );
    att1E2e.steps.splice(att1E2e.steps.indexOf(downloadStep), 1);
    att1E2e.steps.splice(downloadIndex, 0, downloadStep);
    replay();
    downloadStep.conclusion = "success";
    assert.throws(
      replay,
      /approval requires ci-test-rerun-approved strictly after the last failure/,
    );

    // 7. (R3-02) A union failure whose step record lacks started_at is still counted from its
    // completion time: no label is rejected, a later label is accepted.
    delete unionStep.started_at;
    gateStep.conclusion = "success";
    assert.throws(
      replay,
      /approval requires ci-test-rerun-approved strictly after the last failure/,
    );
    pr.labels.push(label);
    timeline.push({ event: "labeled", label, created_at: "2026-11-30T08:20:17Z" });
    replay();
  }

  // Scenario B (Control): Attempt 1 fails shard 2's "Verify web e2e bundle" at 08:09:36Z;
  // Attempt 2 reruns shard 2 (to green) + aggregate e2e.
  {
    const att1Jobs = makeNormalizedAttempt1Jobs();
    const greenShard2 = structuredClone(att1Jobs.find((j) => j.name === "e2e (2/4)"));
    const att1Shard2 = att1Jobs.find((j) => j.name === "e2e (2/4)");
    att1Shard2.conclusion = "failure";
    const verifyBundleStep = att1Shard2.steps.find((s) => s.name === "Verify web e2e bundle");
    verifyBundleStep.conclusion = "failure";
    const failIso = verifyBundleStep.completed_at;
    assert.ok(failIso, "expected real completed_at on Verify web e2e bundle");
    for (const laterName of ["Run Playwright shard 2/4", "Verify nonempty shard"]) {
      const st = att1Shard2.steps.find((s) => s.name === laterName);
      st.conclusion = "skipped";
    }

    const currentRun = { ...fixture.run, run_attempt: 2, status: "in_progress", conclusion: null };
    const att2E2e = {
      id: 141719999998,
      name: "e2e",
      status: "in_progress",
      conclusion: null,
      steps: [{ name: "Verify e2e gate result", status: "in_progress", conclusion: null }],
    };
    const pr = { head: { sha }, labels: [] };
    const timeline = [];
    const api = new Map([
      ["actions/runs/" + currentRun.id, currentRun],
      ["actions/workflows/" + currentRun.workflow_id + "/runs?head_sha=" + sha, [currentRun]],
      ["actions/runs/" + currentRun.id + "/attempts/1/jobs", att1Jobs],
      ["actions/runs/" + currentRun.id + "/attempts/2/jobs", [greenShard2, att2E2e]],
      ["pulls/291", pr],
      ["issues/291/timeline", timeline],
    ]);
    const replay = () =>
      checkHistory(
        (path) => {
          assert.ok(api.has(path), "missing API receipt: " + path);
          return api.get(path);
        },
        {
          HEAD_SHA: sha,
          GITHUB_RUN_ID: String(currentRun.id),
          GITHUB_RUN_ATTEMPT: "2",
          PR_NUMBER: "291",
          CLASSIFY_RESULT: "success",
          DOCS_ONLY: "false",
          WEB_E2E_NEEDED: "true",
          CONTRACT_CHANGED: "false",
          SHARD_RESULT: "success",
        },
      );

    assert.throws(replay, /approval requires ci-test-rerun-approved strictly after the last failure/);
    pr.labels.push(label);
    timeline.push({ event: "labeled", label, created_at: failIso });
    assert.throws(replay, /approval requires ci-test-rerun-approved strictly after the last failure/);
    const afterIso = new Date(Date.parse(failIso) + 1000).toISOString();
    timeline.push({ event: "labeled", label, created_at: afterIso });
    replay();
  }
});

test("verifyShardReceipt, verifyShardPlan, and verifyShardFromEnv reject missing shard/weights, drift, and duplicates", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const {
    buildShardPlanFromReports,
    verifyShardFromEnv,
    verifyShardPlan,
    verifyShardReceipt,
    verifyUnion,
  } = await import("./verify-playwright-count.mjs");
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
  // Missing expectedActiveKeys is never allowed to degrade to a nonempty check!
  assert.throws(
    () => verifyShardReceipt(valid),
    /missing expected shard active case list/,
  );
  assert.throws(
    () => verifyShardReceipt(valid, ["[desktop] sample.spec.ts › case A", "[desktop] sample.spec.ts › case B"]),
    /do not match expected/,
  );

  const unexpectedSkip = makeReport([["case A", "desktop", "skipped", ["skipped"]]]);
  assert.throws(
    () => verifyShardReceipt(unexpectedSkip, ["[desktop] sample.spec.ts › case A"]),
    /shard contains no executed cases/,
  );

  const partialDesktopSkip = makeReport([
    ["case A", "desktop", "passed", ["passed"]],
    ["case B", "desktop", "skipped", ["skipped"]],
  ]);
  assert.throws(
    () =>
      verifyShardReceipt(partialDesktopSkip, [
        "[desktop] sample.spec.ts › case A",
        "[desktop] sample.spec.ts › case B",
      ]),
    /unexpected unexecuted or skipped test/,
  );

  const full = makeReport([
    ["c1", "desktop", "passed", []],
    ["c2", "desktop", "passed", []],
    ["c3", "desktop", "passed", []],
    ["c4", "desktop", "passed", []],
  ]);
  const s1 = makeReport([["c1", "desktop", "passed", ["passed"]]]);
  const s2 = makeReport([
    ["c2", "desktop", "passed", ["passed"]],
    ["c2b", "desktop", "passed", ["passed"]],
  ]);
  const s3 = makeReport([["c3", "desktop", "passed", ["passed"]]]);
  const s4 = makeReport([["c4", "desktop", "passed", ["passed"]]]);
  const fullWith2b = makeReport([
    ["c1", "desktop", "passed", []],
    ["c2", "desktop", "passed", []],
    ["c2b", "desktop", "passed", []],
    ["c3", "desktop", "passed", []],
    ["c4", "desktop", "passed", []],
  ]);
  assert.deepEqual(verifyUnion(fullWith2b, [s1, s2, s3, s4]), {
    shardActiveCounts: [1, 2, 1, 1],
    shardCounts: [1, 2, 1, 1],
    total: 5,
    totalActive: 5,
  });

  // Duplicate across shards
  assert.throws(() => verifyUnion(full, [s1, s1, s3, s4]), /duplicate case/);
  // Missing case
  const fullWith5 = makeReport([
    ["c1", "desktop", "passed", []],
    ["c2", "desktop", "passed", []],
    ["c2b", "desktop", "passed", []],
    ["c3", "desktop", "passed", []],
    ["c4", "desktop", "passed", []],
    ["c5", "desktop", "passed", []],
  ]);
  assert.throws(
    () => verifyUnion(fullWith5, [s1, s2, s3, s4]),
    /union of 4 shards does not equal/,
  );

  // Build common plan and test CLI env verification (missing PLAYWRIGHT_SHARD, missing weights, weight drift, suite deletion).
  const headSha = "a".repeat(40);
  const plan = buildShardPlanFromReports(fullWith2b, [s1, s2, s3, s4], {
    gitHeadSha: headSha,
    weights: "27:26:25:22",
  });
  const temp = mkdtempSync(join(tmpdir(), "pw-cli-verify-"));
  try {
    const planPath = join(temp, "shard-plan.json");
    const receiptPath = join(temp, "shard2.json");
    writeFileSync(planPath, JSON.stringify(plan));
    writeFileSync(receiptPath, JSON.stringify(s2));

    assert.deepEqual(
      verifyShardFromEnv({
        PLAYWRIGHT_SHARD: "2/4",
        PLAYWRIGHT_SHARD_PLAN: planPath,
        PWTEST_SHARD_WEIGHTS: "27:26:25:22",
        RECEIPT: receiptPath,
      }),
      { shardSpec: "2/4", total: 2, weights: "27:26:25:22" },
    );

    // Unset PLAYWRIGHT_SHARD must fail closed (never degrade to nonempty check).
    assert.throws(
      () =>
        verifyShardFromEnv({
          PLAYWRIGHT_SHARD_PLAN: planPath,
          PWTEST_SHARD_WEIGHTS: "27:26:25:22",
          RECEIPT: receiptPath,
        }),
      /missing or invalid PLAYWRIGHT_SHARD/,
    );

    // Unset or drifted PWTEST_SHARD_WEIGHTS must fail closed.
    assert.throws(
      () =>
        verifyShardFromEnv({
          PLAYWRIGHT_SHARD: "2/4",
          PLAYWRIGHT_SHARD_PLAN: planPath,
          RECEIPT: receiptPath,
        }),
      /missing or invalid PWTEST_SHARD_WEIGHTS/,
    );
    assert.throws(
      () =>
        verifyShardFromEnv({
          PLAYWRIGHT_SHARD: "2/4",
          PLAYWRIGHT_SHARD_PLAN: planPath,
          PWTEST_SHARD_WEIGHTS: "25:25:25:25",
          RECEIPT: receiptPath,
        }),
      /shard weights mismatch against common plan/,
    );

    // Deleting a case from shard 2 receipt fails closed against common plan.
    const truncatedS2 = makeReport([["c2", "desktop", "passed", ["passed"]]]);
    const truncatedPath = join(temp, "shard2-truncated.json");
    writeFileSync(truncatedPath, JSON.stringify(truncatedS2));
    assert.throws(
      () =>
        verifyShardFromEnv({
          PLAYWRIGHT_SHARD: "2/4",
          PLAYWRIGHT_SHARD_PLAN: planPath,
          PWTEST_SHARD_WEIGHTS: "27:26:25:22",
          RECEIPT: truncatedPath,
        }),
      /executed shard cases do not match expected shard case list/,
    );

    // Empty shard in plan fails verifyShardPlan.
    const brokenPlan = structuredClone(plan);
    brokenPlan.shards["4/4"] = { activeKeys: [], allKeys: [] };
    assert.throws(() => verifyShardPlan(brokenPlan), /zero total cases in plan/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("a shard that exceeded timeout-minutes (reported as cancelled) still needs a later rerun approval", () => {
  const timeoutAnnotations = JSON.parse(readFileSync(
    new URL("./fixtures/check-run-annotations-timeout.json", import.meta.url), "utf8",
  ));
  assert.equal(isTimeoutAnnotationSet(timeoutAnnotations), true);
  for (const annotations of Object.values(recordedAnnotations)) {
    assert.equal(isTimeoutAnnotationSet(annotations), false);
  }
  assert.throws(() => isTimeoutAnnotationSet(undefined), /annotations must be an array/);

  const [prior, current] = JSON.parse(readFileSync(
    new URL("./fixtures/pr-281-e2e-history.json", import.meta.url), "utf8",
  ));
  current.jobs.find((job) => job.name === "build · test · contract").steps.push({
    name: "SaaS outreach and identity entry points",
    conclusion: "success",
  });
  // The earlier attempt ran a full shard that the platform stopped at its time limit.
  const timedOutShard = structuredClone(current.jobs.find((job) => job.name === "e2e (2/4)"));
  timedOutShard.id = 987654321;
  timedOutShard.conclusion = "cancelled";
  const runStep = timedOutShard.steps.find((step) => step.name === "Run Playwright shard 2/4");
  runStep.conclusion = "cancelled";
  assert.ok(runStep.started_at && runStep.completed_at, "fixture shard step must have executed");
  for (const step of timedOutShard.steps.slice(timedOutShard.steps.indexOf(runStep) + 1)) {
    step.conclusion = "skipped";
  }
  prior.jobs.push(timedOutShard);

  const label = { name: "ci-test-rerun-approved" };
  const sha = current.run.head_sha;
  const pr = { head: { sha }, labels: [] };
  const timeline = [];
  const annotationsPath = "check-runs/987654321/annotations";
  const api = new Map([
    ["actions/runs/" + current.run.id, current.run],
    ["actions/workflows/" + current.run.workflow_id + "/runs?head_sha=" + sha, [current.run, prior.run]],
    ...[current, prior].map(({ run, jobs }) => ["actions/runs/" + run.id + "/attempts/1/jobs", jobs]),
    ["pulls/281", pr],
    ["issues/281/timeline", timeline],
    ...annotationRoutes(),
    [annotationsPath, timeoutAnnotations],
  ]);
  const replay = () => checkHistory((path, key) => {
    if (path.endsWith("/annotations")) assert.equal(key, "annotations");
    assert.ok(api.has(path), "missing API receipt: " + path);
    return api.get(path);
  }, {
    HEAD_SHA: sha, GITHUB_RUN_ID: current.run.id, GITHUB_RUN_ATTEMPT: current.run.run_attempt,
    PR_NUMBER: "281", CLASSIFY_RESULT: "success", DOCS_ONLY: "false", WEB_E2E_NEEDED: "true",
    CONTRACT_CHANGED: "false", SHARD_RESULT: "success",
  });
  // Timed out: no label, or a label not after the interruption, is rejected; a later label passes.
  assert.throws(replay, /approval requires/);
  pr.labels.push(label);
  timeline.push({ label, event: "labeled", created_at: runStep.completed_at });
  assert.throws(replay, /approval requires/);
  timeline.push({ label, event: "labeled", created_at: new Date(Date.parse(runStep.completed_at) + 1000).toISOString() });
  replay();

  // A concurrency or manual cancellation of the same shard is not a test failure.
  pr.labels.length = 0;
  timeline.length = 0;
  api.set(annotationsPath, recordedAnnotations["141609983551"]);
  replay();

  // Without annotation evidence the history cannot be judged.
  api.delete(annotationsPath);
  assert.throws(replay, /missing API receipt: check-runs\/987654321/);

  // Multi-page check-run annotations flatten across pages via createGitHubGetter.
  const calls = [];
  const firstPageWarnings = Array.from({ length: 100 }, (_, idx) => ({
    annotation_level: "warning",
    message: "Warning #" + idx,
  }));
  const ghGet = createGitHubGetter((args) => {
    calls.push(args);
    if (args.at(-1) === "repos/mlhjyx/gain-saas/check-runs/987654321/annotations?per_page=100") {
      return JSON.stringify([firstPageWarnings, timeoutAnnotations]);
    }
    throw new Error("unexpected gh call: " + args.join(" "));
  }, "mlhjyx/gain-saas");
  const flattened = ghGet(annotationsPath, "annotations");
  assert.equal(flattened.length, 100 + timeoutAnnotations.length);
  assert.equal(isTimeoutAnnotationSet(flattened), true);
  assert.deepEqual(calls, [[
    "api", "--paginate", "--slurp",
    "repos/mlhjyx/gain-saas/check-runs/987654321/annotations?per_page=100",
  ]]);
  api.set(annotationsPath, flattened);
  assert.throws(replay, /approval requires/);
});

for (const [name, jobName, stepName, annotationFixture] of [
  ["aggregate timeout reported as cancelled requires later rerun approval",
    "e2e", "Verify e2e shard plan union", "timeout"],
  ["aggregate concurrency cancellation does not require rerun approval",
    "e2e", "Verify e2e shard plan union", "concurrency"],
  ["Playwright shard timeout reported as cancelled requires later rerun approval",
    "e2e (2/4)", "Run Playwright shard 2/4", "timeout"],
]) {
  test(name, () => {
    const [, current] = JSON.parse(readFileSync(
      new URL("./fixtures/pr-281-e2e-history.json", import.meta.url), "utf8",
    ));
    current.jobs.find((job) => job.name === "build · test · contract").steps.push({
      name: "SaaS outreach and identity entry points",
      conclusion: "success",
    });
    const prior = { ...current.run, id: 1, status: "completed", conclusion: "cancelled" };
    const completedAt = "2026-12-01T00:01:00Z";
    const interrupted = {
      id: 2, name: jobName, status: "completed", conclusion: "cancelled",
      steps: [{
        name: stepName, conclusion: "cancelled",
        started_at: "2026-12-01T00:00:00Z", completed_at: completedAt,
      }],
    };
    const annotations = annotationFixture === "timeout"
      ? JSON.parse(readFileSync(new URL("./fixtures/check-run-annotations-timeout.json", import.meta.url), "utf8"))
      : recordedAnnotations["141609983551"];
    const { id, head_sha: sha, run_attempt: attempt, workflow_id: workflow } = current.run;
    const pr = { head: { sha }, labels: [] };
    const timeline = [];
    const annotationsPath = "check-runs/2/annotations";
    const api = new Map([
      ["actions/runs/" + id, current.run],
      ["actions/workflows/" + workflow + "/runs?head_sha=" + sha, [current.run, prior]],
      ["actions/runs/" + id + "/attempts/" + attempt + "/jobs", current.jobs],
      ["actions/runs/1/attempts/1/jobs", [interrupted]],
      [annotationsPath, annotations],
      ["pulls/281", pr],
      ["issues/281/timeline", timeline],
    ]);
    const annotationReads = [];
    const replay = () => checkHistory((path, key) => {
      if (path.endsWith("/annotations")) annotationReads.push([path, key]);
      assert.ok(api.has(path), "missing API receipt: " + path);
      return api.get(path);
    }, {
      HEAD_SHA: sha, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt,
      PR_NUMBER: "281", CLASSIFY_RESULT: "success", DOCS_ONLY: "false", WEB_E2E_NEEDED: "true",
      CONTRACT_CHANGED: "false", SHARD_RESULT: "success",
    });
    if (annotationFixture === "concurrency") {
      assert.doesNotThrow(replay);
      assert.deepEqual(annotationReads, [[annotationsPath, "annotations"]]);
      return;
    }

    const requiresApproval = /approval requires ci-test-rerun-approved strictly after the last failure/;
    assert.throws(replay, requiresApproval);
    const label = { name: "ci-test-rerun-approved" };
    pr.labels.push(label);
    timeline.push({ label, event: "labeled", created_at: completedAt });
    assert.throws(replay, requiresApproval);
    timeline.push({ label, event: "labeled", created_at: "2026-12-01T00:01:01Z" });
    assert.doesNotThrow(replay);
    assert.deepEqual(annotationReads, Array.from({ length: 3 }, () => [annotationsPath, "annotations"]));
  });
}
