import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { checkHistory, verifyShards, recordAttempt, verifyApproval, createGitHubGetter } from "./e2e-gate.mjs";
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
  jobs.get("e2e (1/4)").steps[0].conclusion = "skipped";
  assert.throws(() => verifyShards("success", "true", "success", jobs));
  jobs.delete("e2e (1/4)");
  assert.throws(() => verifyShards("success", "true", "success", jobs));
  assert.throws(() => recordAttempt(jobs, [shard(1), shard(1)]));
});
test("contract approval must still exist on the candidate and postdate its last failure", () => {
  const label = { name: "engine-contract-breaking-approved" };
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
      "CI governance tests",
      "Action pins (40-hex SHA)",
      "Engine call surface",
      "Engine contract pin（offline）",
      "Engine client types must match the pinned contract",
      "Compare producer pin against event base",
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
  const api = new Map([
    ["actions/runs/4", current],
    ["actions/workflows/7/runs?head_sha=head", [current, prior]],
    ["actions/runs/4/attempts/1/jobs", [...core, ...[1, 2, 3].map(shard)]],
    ["actions/runs/4/attempts/2/jobs", [shard(4)]],
    ["actions/runs/1/attempts/1/jobs", [failed, shard(4)]],
    ["pulls/2", { head: { sha: "head" }, labels: [] }],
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
  // The earlier shard failed. A successful rerun needs no test approval and
  // does not query annotations even when the interrupted shard was cancelled.
  run();
  failed.conclusion = failed.steps[0].conclusion = "cancelled";
  failed.steps[0].started_at = "2025-12-31T23:59:00Z";
  run();
  failed.conclusion = failed.steps[0].conclusion = "failure";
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
  prior.conclusion = "cancelled";
  api.set(history, []);
  run();
  prior.conclusion = "failure";
  assert.throws(run, /missing attempt/);
  const contractLabel = { name: "engine-contract-breaking-approved" };
  api.get("pulls/2").labels.push(contractLabel);
  const contractStep = { ...failed.steps[0], name: "oasdiff engine contract breaking" };
  const build = { id: 9, name: "build · test · contract", conclusion: "failure", steps: [contractStep] };
  api.set(history, [build]);
  assert.throws(run, /approval/);
  build.steps.unshift({ ...contractStep, conclusion: "success" });
  assert.throws(run, /duplicate historical contract checks/);
  build.steps.shift();
  build.conclusion = contractStep.conclusion = "cancelled";
  contractStep.started_at = "2025-12-31T23:59:00Z";
  api.set("check-runs/9/annotations", []);
  run();
  api.set("check-runs/9/annotations", [{ message: "job has exceeded the maximum execution time" }]);
  assert.throws(run, /approval/);
  api.get("issues/2/timeline").push({ event: "labeled", label: contractLabel, created_at: "2026-01-01T00:01:00Z" });
  run();
  // Completed leaves can be checked while a previous run's aggregate drains.
  prior.status = "in_progress";
  prior.event = "push";
  api.set(history, [{ ...failed, status: "completed" }, { name: "e2e", status: "in_progress" }]);
  run();
  api.set(history, [{ ...failed, status: "in_progress" }]);
  assert.throws(run, /unfinished checks/);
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

test("an unexpanded cancelled matrix does not add a fifth shard on rerun", () => {
  const [prior, current] = JSON.parse(readFileSync(
    new URL("./fixtures/pr-281-e2e-history.json", import.meta.url), "utf8",
  ));
  // Keep the captured cancellation and supply the new receipt for the current build.
  current.jobs.find((job) => job.name === "build · test · contract").steps.push({
    name: "SaaS outreach and identity entry points",
    conclusion: "success",
  });
  const sha = current.run.head_sha;
  const api = new Map([
    ["actions/runs/" + current.run.id, current.run],
    ["actions/workflows/" + current.run.workflow_id + "/runs?head_sha=" + sha, [current.run, prior.run]],
    ...[current, prior].map(({ run, jobs }) => ["actions/runs/" + run.id + "/attempts/1/jobs", jobs]),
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

test("interrupted contract checks read annotations across pages", () => {
  const warning = { message: "warning" };
  const timeout = { message: "job has exceeded the maximum execution time" };
  const get = createGitHubGetter(args => {
    assert.deepEqual(args, ["api", "--paginate", "--slurp", "repos/org/repo/check-runs/9/annotations?per_page=100"]);
    return JSON.stringify([Array(100).fill(warning), [timeout]]);
  }, "org/repo");
  const annotations = get("check-runs/9/annotations", "annotations");
  assert.equal(annotations.length, 101);
  assert.deepEqual(annotations.at(-1), timeout);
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

test("current shard bundle checks still apply after a failed attempt without rerun approval", () => {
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
      "CI governance tests",
      "Action pins (40-hex SHA)",
      "Engine call surface",
      "Engine contract pin（offline）",
      "Engine client types must match the pinned contract",
      "Compare producer pin against event base",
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
  const api = new Map([
    ["actions/runs/50", current],
    ["actions/workflows/7/runs?head_sha=head-5b", [current]],
    [
      "actions/runs/50/attempts/1/jobs",
      [
        ...core, bundleShard(1), failedShard2, bundleShard(3), bundleShard(4),
        { name: "e2e", conclusion: "failure", steps: [
          { name: "Verify e2e shard plan union", conclusion: "failure" },
        ] },
      ],
    ],
    ["actions/runs/50/attempts/2/jobs", [bundleShard(2)]],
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

  // No approval or annotation route is available for ordinary E2E failures.
  run();
  const rerun = api.get("actions/runs/50/attempts/2/jobs");
  rerun[0].steps[1].conclusion = "failure";
  assert.throws(run, /Verify web e2e bundle/);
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
