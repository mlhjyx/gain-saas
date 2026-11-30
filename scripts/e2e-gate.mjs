import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function recordAttempt(jobs, attempt) {
  const names = new Set();
  for (const job of attempt) {
    assert.ok(!names.has(job.name), "duplicate job in attempt: " + job.name);
    names.add(job.name);
    jobs.set(job.name, job);
  }
}

export function verifyShards(classification, needed, result, jobs) {
  assert.equal(classification, "success", "classification failed");
  assert.ok(["true", "false"].includes(needed), "missing or invalid web_e2e_needed");
  const webBuild = jobs.get("build web (e2e)");
  const shards = [...jobs.values()].filter((job) => job.name.startsWith("e2e ("));
  if (needed === "false") {
    assert.equal(result, "skipped");
    if (webBuild) assert.equal(webBuild.conclusion, "skipped", "expected build web (e2e) skipped");
    assert.ok(shards.every((job) => job.conclusion === "skipped"));
    return;
  }
  assert.equal(result, "success");
  assert.equal(shards.length, 4);
  if (webBuild) {
    requireSteps(jobs, "build web (e2e)", [
      "Build shared + web (e2e 产物)",
      "Upload web e2e bundle",
    ]);
  }
  for (let i = 1; i <= 4; i++) {
    const job = jobs.get("e2e (" + i + "/4)");
    assert.equal(job?.conclusion, "success", "missing or unsuccessful shard " + i);
    const prepSteps = webBuild
      ? ["Download web e2e bundle", "Verify web e2e bundle"]
      : ["Build shared + web (e2e 产物)"];
    for (const name of [...prepSteps, "Run Playwright shard " + i + "/4", "Verify nonempty shard"]) {
      assert.deepEqual(
        job.steps.filter((step) => step.name === name).map((step) => step.conclusion),
        ["success"],
        name,
      );
    }
  }
}

export function verifyApproval(pr, events, sha, failure, name = "ci-test-rerun-approved") {
  const latest = events
    .filter((e) => e.label?.name === name && ["labeled", "unlabeled"].includes(e.event))
    .at(-1);
  assert.ok(
    pr.head.sha === sha &&
      pr.labels.some((label) => label.name === name) &&
      latest?.event === "labeled" &&
      Date.parse(latest.created_at) > failure,
    "approval requires " + name + " strictly after the last failure",
  );
  return latest;
}

const setup = new Set([
  "Ensure system workflow parser",
  "Upload Playwright artifacts on failure",
  "Upload web e2e bundle",
  "Post Upload web e2e bundle",
  "Download web e2e bundle",
  "Post Download web e2e bundle",
  "Set up job",
  "Complete job",
  "Install",
  "Enable corepack (pnpm 11 per packageManager)",
  "Cache pnpm store",
  "Post Cache pnpm store",
  "Post Cache Playwright browsers",
  "Prisma generate (server client)",
  "Cache Playwright browsers",
  "Install Playwright chromium (full on cache miss)",
  "Install Playwright OS deps (on browser cache hit)",
]);
const classificationGuard = "Fail closed when change classification did not succeed";
const checks = new Set([
  "Classify candidate changes",
  classificationGuard,
  "Compare candidate gates with event base",
  "Compare producer pin against event base",
  "Resolve breaking approval",
  "Load committed scanning policy",
  "Gitleaks",
  "Docs-only fast path（无代码/合同变化）",
  "Verify e2e gate result",
  "Reject cancelled candidate",
  "Test",
  "SaaS outreach and identity entry points",
  "Web typecheck",
  "Verify nonempty shard",
  "Verify web e2e bundle",
  "Verify e2e shard plan union",
  "Workflow topology",
  "CI governance tests",
  "Engine call surface",
  "Action pins (40-hex SHA)",
  "Engine contract pin（offline）",
  "Engine client types must match the pinned contract",
  "Zero-jargon terminology lint",
  "Date format lint",
  "Build (shared → ops-pg → engine-client → server → web)",
  "Build shared + web (e2e 产物)",
]);

const permanentBuildSteps = [
  classificationGuard,
  "Workflow topology",
  "CI governance tests",
  "Action pins (40-hex SHA)",
  "Engine call surface",
  "Engine contract pin（offline）",
  "Engine client types must match the pinned contract",
  "Compare producer pin against event base",
];
const codeSteps = [
  "Zero-jargon terminology lint",
  "Date format lint",
  "Prisma generate (server client)",
  "Build (shared → ops-pg → engine-client → server → web)",
  "Web typecheck",
  "Test",
  "SaaS outreach and identity entry points",
];

function requireSteps(jobs, name, steps) {
  const job = jobs.get(name);
  assert.equal(job?.conclusion, "success", "missing successful job " + name);
  for (const step of steps) {
    assert.deepEqual(
      job.steps.filter((item) => item.name === step).map((item) => item.conclusion),
      ["success"],
      name + " missing successful " + step,
    );
  }
}

export function verifyBuild(jobs, env) {
  assert.ok(["true", "false"].includes(env.CONTRACT_CHANGED), "missing producer comparison");
  assert.ok(
    ["true/false", "false/true", "false/false"].includes(env.DOCS_ONLY + "/" + env.WEB_E2E_NEEDED),
    "invalid classification",
  );
  requireSteps(jobs, "classify changes", ["Classify candidate changes"]);
  requireSteps(jobs, "secret scan", ["Load committed scanning policy", "Gitleaks"]);
  const steps = [...permanentBuildSteps];
  if (env.PR_NUMBER) steps.push("Compare candidate gates with event base");
  if (env.CONTRACT_CHANGED === "true") steps.push("Resolve breaking approval", "oasdiff engine contract breaking");
  if (env.DOCS_ONLY === "false") steps.push(...codeSteps);
  requireSteps(jobs, "build · test · contract", steps);
}

export function classifyStep(name) {
  if (setup.has(name) || /^(Post )?Run actions\/(checkout|setup-node)@[a-f0-9]{40}$/.test(name) ||
      /^Build oasdiff\/oasdiff-action\/breaking@[a-f0-9]{40}$/.test(name)) return "setup";
  if (name === "oasdiff engine contract breaking") return "contract";
  if (checks.has(name) || /^Run Playwright shard [1-4]\/4$/.test(name)) return "check";
}

function cancelledBeforeExecution(job) {
  return job?.conclusion === "cancelled" && Array.isArray(job.steps) && job.steps.every(
    step => step.conclusion === "skipped" ||
      (!step.started_at && (step.conclusion === null || step.conclusion === "cancelled")),
  );
}

// The classifier output is missing whenever its job is cancelled before the
// classification step itself executes (for example while it is still checking
// out), so the build guard's failure only reports that cancellation. If the
// classification step started, a guard failure still needs investigation.
function classifierStepNeverExecuted(job) {
  if (job?.conclusion !== "cancelled" || !Array.isArray(job.steps)) return false;
  const step = job.steps.find((s) => s.name === "Classify candidate changes");
  return !step || step.conclusion === "skipped" ||
    (!step.started_at && (step.conclusion === null || step.conclusion === "cancelled"));
}

const derivedAggregateSteps = new Set([
  "Verify e2e gate result",
  "Reject cancelled candidate",
]);
// Aggregate checks that run under !cancelled() and read an input fetched earlier
// in the same job. When that input step did not succeed, the check only reports
// the missing input; the input failure itself is classified on its own (a bundle
// download failure is a registered setup failure).
const aggregateCheckInputs = new Map([
  ["Verify e2e shard plan union", "Download web e2e bundle"],
]);

// The exemption needs one unambiguous input receipt: exactly one step with the
// input name, recorded before the check, with an explicit failure. Duplicate
// names, a skipped/cancelled/unknown input, or a missing or reordered input
// leave the check failure counted, so it still needs a later approval.
function inputExplicitlyFailedBefore(job, step, input) {
  const steps = job.steps;
  const inputs = steps.filter((s) => s.name === input);
  if (inputs.length !== 1) return false;
  if (!["failure", "timed_out"].includes(inputs[0].conclusion)) return false;
  return steps.indexOf(inputs[0]) < steps.indexOf(step);
}

// GitHub reports a job that hit `timeout-minutes` as conclusion "cancelled" in both the
// Jobs and Check Runs APIs; only the check-run annotations tell it apart from a manual or
// concurrency cancellation (both say "The operation was canceled.", a timeout adds this).
export const JOB_TIMEOUT_ANNOTATION = /has exceeded the maximum execution time/;

export function isTimeoutAnnotationSet(annotations) {
  assert.ok(Array.isArray(annotations), "check-run annotations must be an array");
  return annotations.some(
    (entry) => typeof entry?.message === "string" && JOB_TIMEOUT_ANNOTATION.test(entry.message),
  );
}

function recordFailures(job, failures, classifierNeverRan, timedOut) {
  const aggregate = job.name === "e2e";
  const aggregateInProgress = aggregate && job.status === "in_progress";
  if (aggregateInProgress && !Array.isArray(job.steps)) return;
  assert.ok(Array.isArray(job.steps), "missing historical steps in " + job.name);
  // An executed step interrupted inside a cancelled job may be a platform timeout, which
  // must not recover without a later rerun approval; classify it from the annotations.
  const interrupted = job.conclusion === "cancelled" && job.steps.some(
    (s) => s.conclusion === "cancelled" && s.started_at && classifyStep(s.name) !== "setup",
  );
  const jobTimedOut = job.conclusion === "timed_out" || (interrupted && timedOut(job));
  const failed = job.steps.filter(
    (s) =>
      ["failure", "timed_out"].includes(s.conclusion) ||
      (s.conclusion === "cancelled" && jobTimedOut && s.started_at),
  );
  if (!failed.length && !aggregateInProgress) {
    assert.ok(
      ["success", "skipped", "cancelled"].includes(job.conclusion),
      "unclassified failure in " + job.name,
    );
  }
  for (const step of failed) {
    if (aggregate) {
      if (derivedAggregateSteps.has(step.name)) continue;
      const input = aggregateCheckInputs.get(step.name);
      if (input && inputExplicitlyFailedBefore(job, step, input)) continue;
    }
    // The build guard reports the missing output of its cancelled prerequisite.
    // A guard failure after an executed classifier still needs investigation.
    if (classifierNeverRan && job.name === "build · test · contract" && step.name === classificationGuard) continue;
    const kind = classifyStep(step.name);
    assert.ok(kind, "unclassified failure: " + step.name);
    if (kind === "setup") continue;
    // A failure without started_at is still counted from its completion time.
    const end = Date.parse(step.completed_at);
    assert.ok(Number.isFinite(end), "missing failure timestamp");
    failures[kind] = Math.max(failures[kind], end);
  }
}

export function checkHistory(get, env) {
  const sha = env.HEAD_SHA;
  const id = Number(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);
  const current = get("actions/runs/" + id);
  assert.ok(
    current.path === ".github/workflows/ci.yml" &&
      current.head_sha === sha &&
      current.run_attempt === attempt,
  );
  const runs = get(
    "actions/workflows/" + current.workflow_id + "/runs?head_sha=" + sha,
    "workflow_runs",
  );
  const timedOut = (job) => {
    assert.ok(Number.isSafeInteger(job?.id), "cancelled job " + job?.name + " has no check-run id");
    return isTimeoutAnnotationSet(get("check-runs/" + job.id + "/annotations", "annotations"));
  };
  assert.ok(runs.some((run) => run.id === id && run.run_attempt === attempt));
  const jobs = new Map();
  const failures = { check: 0, contract: 0 };
  for (const run of runs) {
    assert.ok(
      run.head_sha === sha &&
        run.workflow_id === current.workflow_id &&
        Number.isSafeInteger(run.run_attempt) &&
        run.run_attempt >= 1,
    );
    for (let n = 1; n <= run.run_attempt; n++) {
      const rows = get("actions/runs/" + run.id + "/attempts/" + n + "/jobs", "jobs");
      if (!rows.length && (run.id !== id || n !== attempt)) {
        const metadata = n === run.run_attempt ? run : get("actions/runs/" + run.id + "/attempts/" + n);
        if (metadata.status === "completed" && metadata.conclusion === "cancelled") continue;
      }
      assert.ok(rows.length, "missing attempt jobs");
      if (run.id !== id && n === run.run_attempt && run.status !== "completed") {
        // An older PR run may still be draining its always() aggregate. Its leaf
        // receipts are final once every leaf has completed.
        assert.ok(rows.some(job => job.name === "e2e" && job.status === "in_progress") &&
          rows.every(job => job.name === "e2e" || job.status === "completed"),
          "another run for this candidate has unfinished checks");
      }
      if (run.id === id) {
        // An unexpanded historical matrix has no shard result to inherit.
        const receipts = n === attempt ? rows : rows.filter(job =>
          !(job.name === "e2e (${{ matrix.shard }}/4)" && cancelledBeforeExecution(job)));
        recordAttempt(jobs, receipts);
      }
      if (run.id !== id || n !== attempt) {
        const classifierNeverRan = classifierStepNeverExecuted(rows.find(job => job.name === "classify changes"));
        for (const job of rows) recordFailures(job, failures, classifierNeverRan, timedOut);
      }
    }
  }
  verifyBuild(jobs, env);
  verifyShards(env.CLASSIFY_RESULT, env.WEB_E2E_NEEDED, env.SHARD_RESULT, jobs);
  for (const [kind, lastFailure] of Object.entries(failures)) {
    if (!lastFailure) continue;
    assert.ok(env.PR_NUMBER, "prior test failure on main");
    const label = verifyApproval(
      get("pulls/" + env.PR_NUMBER),
      get("issues/" + env.PR_NUMBER + "/timeline", "timeline"),
      sha,
      lastFailure,
      kind === "contract" ? "engine-contract-breaking-approved" : "ci-test-rerun-approved",
    );
    console.log(
      "Rerun approval for",
      sha,
      "at",
      label.created_at,
      "after test failure",
      new Date(lastFailure).toISOString(),
    );
  }
}

export function createGitHubGetter(
  runGh = (args) => execFileSync("gh", args, { maxBuffer: 64 * 1024 * 1024 }),
  repository = process.env.GITHUB_REPOSITORY,
) {
  return (path, key) => {
    const args = ["api"];
    if (key) args.push("--paginate", "--slurp");
    const suffix = key ? (path.includes("?") ? "&" : "?") + "per_page=100" : "";
    const data = JSON.parse(
      runGh([...args, "repos/" + repository + "/" + path + suffix]),
    );
    if (!key) return data;
    if (key === "timeline" || key === "annotations") return data.flat();
    const rows = data.flatMap((page) => page[key]);
    assert.equal(rows.length, data[0].total_count, "incomplete API pagination");
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, "duplicate API rows");
    return rows;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkHistory(createGitHubGetter(), process.env);
}
