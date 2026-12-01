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

export function verifyApproval(pr, events, sha, failure) {
  const name = "engine-contract-breaking-approved";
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

const permanentBuildSteps = [
  "Fail closed when change classification did not succeed",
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
  if (env.CONTRACT_CHANGED === "true") steps.push("Resolve breaking approval", "oasdiff engine contract breaking");
  if (env.DOCS_ONLY === "false") steps.push(...codeSteps);
  requireSteps(jobs, "build · test · contract", steps);
}

function cancelledBeforeExecution(job) {
  return job?.conclusion === "cancelled" && Array.isArray(job.steps) && job.steps.every(
    step => step.conclusion === "skipped" ||
      (!step.started_at && (step.conclusion === null || step.conclusion === "cancelled")),
  );
}

function contractFailureTime(build, get) {
  assert.ok(Array.isArray(build.steps), "missing historical contract steps");
  const checks = build.steps.filter(step => step.name === "oasdiff engine contract breaking");
  assert.ok(checks.length <= 1, "duplicate historical contract checks");
  const [step] = checks;
  if (!step) return 0;

  let failed = ["failure", "timed_out"].includes(step.conclusion);
  if (step.conclusion === "cancelled" && step.started_at) {
    failed = build.conclusion === "timed_out";
    if (build.conclusion === "cancelled") {
      // GitHub reports a platform timeout as cancelled. This distinction still
      // matters when oasdiff itself was interrupted, for contract approval.
      assert.ok(Number.isSafeInteger(build.id), "missing contract check-run id");
      const annotations = get("check-runs/" + build.id + "/annotations", "annotations");
      failed = annotations.some(entry => entry?.message?.includes("has exceeded the maximum execution time"));
    }
  }
  if (!failed) return 0;
  const end = Date.parse(step.completed_at);
  assert.ok(Number.isFinite(end), "missing contract failure timestamp");
  return end;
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
  let lastContractFailure = 0;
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
        for (const build of rows.filter(job => job.name === "build · test · contract")) {
          lastContractFailure = Math.max(lastContractFailure, contractFailureTime(build, get));
        }
      }
    }
  }
  verifyBuild(jobs, env);
  verifyShards(env.CLASSIFY_RESULT, env.WEB_E2E_NEEDED, env.SHARD_RESULT, jobs);
  if (lastContractFailure) {
    assert.ok(env.PR_NUMBER, "prior contract failure on main");
    verifyApproval(
      get("pulls/" + env.PR_NUMBER),
      get("issues/" + env.PR_NUMBER + "/timeline", "timeline"),
      sha,
      lastContractFailure,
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
