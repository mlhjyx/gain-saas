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
  const shards = [...jobs.values()].filter((job) => job.name.startsWith("e2e ("));
  if (needed === "false") {
    assert.equal(result, "skipped");
    assert.ok(shards.every((job) => job.conclusion === "skipped"));
    return;
  }
  assert.equal(result, "success");
  assert.equal(shards.length, 4);
  for (let i = 1; i <= 4; i++) {
    const job = jobs.get("e2e (" + i + "/4)");
    assert.equal(job?.conclusion, "success", "missing or unsuccessful shard " + i);
    for (const name of ["Run Playwright shard " + i + "/4", "Verify nonempty shard"]) {
      assert.deepEqual(
        job.steps.filter((step) => step.name === name).map((step) => step.conclusion),
        ["success"],
        name,
      );
    }
  }
}

export function verifyApproval(pr, events, sha, failure) {
  const name = "ci-test-rerun-approved";
  const latest = events
    .filter((e) => e.label?.name === name && ["labeled", "unlabeled"].includes(e.event))
    .at(-1);
  assert.ok(
    pr.head.sha === sha &&
      pr.labels.some((label) => label.name === name) &&
      latest?.event === "labeled" &&
      Date.parse(latest.created_at) > failure,
    "a current rerun approval strictly after the last test failure is required",
  );
  return latest;
}

const setup = new Set([
  "Ensure system workflow parser",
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
const checks = new Set([
  "Test",
  "Web typecheck",
  "Verify nonempty shard",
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
  "Fail closed when change classification did not succeed",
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
  if (env.CONTRACT_CHANGED === "true") steps.push("oasdiff engine contract breaking");
  if (env.DOCS_ONLY === "false") steps.push(...codeSteps);
  requireSteps(jobs, "build · test · contract", steps);
}

function failureTime(job) {
  if (job.name === "e2e") return 0;
  const failed =
    job.steps?.filter(
      (s) =>
        ["failure", "timed_out"].includes(s.conclusion) ||
        (s.conclusion === "cancelled" && ["failure", "timed_out"].includes(job.conclusion)),
    ) ?? [];
  if (!failed.length) {
    assert.ok(
      ["success", "skipped", "cancelled"].includes(job.conclusion),
      "unclassified failure in " + job.name,
    );
  }
  let time = 0;
  for (const step of failed) {
    if (
      setup.has(step.name) ||
      /^(Post )?Run actions\/(checkout|setup-node)@[a-f0-9]{40}$/.test(step.name)
    )
      continue;
    assert.ok(
      checks.has(step.name) || /^Run Playwright shard [1-4]\/4$/.test(step.name),
      "unclassified failure: " + step.name,
    );
    const end = Date.parse(step.completed_at);
    assert.ok(Number.isFinite(end), "missing failure timestamp");
    time = Math.max(time, end);
  }
  return time;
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
  assert.ok(runs.some((run) => run.id === id && run.run_attempt === attempt));
  const jobs = new Map();
  let lastFailure = 0;
  for (const run of runs) {
    assert.ok(
      run.head_sha === sha &&
        run.workflow_id === current.workflow_id &&
        Number.isSafeInteger(run.run_attempt) &&
        run.run_attempt >= 1,
    );
    assert.ok(
      run.id === id || run.status === "completed",
      "another run for this candidate is unfinished",
    );
    for (let n = 1; n <= run.run_attempt; n++) {
      const rows = get("actions/runs/" + run.id + "/attempts/" + n + "/jobs", "jobs");
      assert.ok(rows.length, "missing attempt jobs");
      if (run.id === id) recordAttempt(jobs, rows);
      if (run.id !== id || n !== attempt) {
        for (const job of rows) lastFailure = Math.max(lastFailure, failureTime(job));
      }
    }
  }
  verifyBuild(jobs, env);
  verifyShards(env.CLASSIFY_RESULT, env.WEB_E2E_NEEDED, env.SHARD_RESULT, jobs);
  if (lastFailure) {
    assert.ok(env.PR_NUMBER, "prior test failure on main");
    const label = verifyApproval(
      get("pulls/" + env.PR_NUMBER),
      get("issues/" + env.PR_NUMBER + "/timeline", "timeline"),
      sha,
      lastFailure,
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkHistory((path, key) => {
    const args = ["api"];
    if (key) args.push("--paginate", "--slurp");
    const suffix = key ? (path.includes("?") ? "&" : "?") + "per_page=100" : "";
    const data = JSON.parse(
      execFileSync(
        "gh",
        [...args, "repos/" + process.env.GITHUB_REPOSITORY + "/" + path + suffix],
        { maxBuffer: 64 * 1024 * 1024 },
      ),
    );
    if (!key) return data;
    if (key === "timeline") return data.flat();
    const rows = data.flatMap((page) => page[key]);
    assert.equal(rows.length, data[0].total_count, "incomplete API pagination");
    assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, "duplicate API rows");
    return rows;
  }, process.env);
}
