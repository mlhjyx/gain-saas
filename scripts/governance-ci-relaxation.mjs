// Extracted with governance-ssh-signature.mjs from the event base, before installation.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { verifySshSignature } from "./governance-ssh-signature.mjs";

export const namespace = "gainos-ci-gate-relaxation";
export const backend = "mlhjyx/global-backend";
export const saas = "mlhjyx/gain-saas";
const ref = "refs/ci-relaxation-receipts";
const week = 7 * 86400000;
const sha = /^[a-f0-9]{40}$/;

function requireMatch(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function digest(findings) {
  requireMatch(Array.isArray(findings) && findings.length > 0 &&
    findings.every(item => typeof item === "string" && item.length), "invalid findings");
  return createHash("sha256").update(JSON.stringify(findings), "utf8").digest("hex");
}

export function validity(issued, expires, now = Date.now()) {
  function utc(value) {
    requireMatch(typeof value === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value), "expected UTC timestamp");
    const ms = Date.parse(value);
    requireMatch(Number.isFinite(ms) &&
      new Date(ms).toISOString() === value.replace(/(:\d\d)Z$/, "$1.000Z"), "invalid UTC date");
    return ms;
  }
  const start = utc(issued);
  const end = utc(expires);
  requireMatch(start <= now && now < end, "receipt expired or not yet valid");
  requireMatch(end - start <= week, "receipt lifetime exceeds seven days");
}

function git(args, failure) {
  try {
    return execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 30000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" } });
  } catch {
    throw new Error(failure);
  }
}

function parse(bytes, label) {
  try { return JSON.parse(bytes); } catch { throw new Error("invalid " + label); }
}

function authorize({ repository, base, head, findings }) {
  requireMatch([backend, saas].includes(repository) && sha.test(base) && sha.test(head), "invalid range");
  requireMatch(process.env.GITHUB_REPOSITORY === repository && process.env.GITHUB_EVENT_PATH, "missing repository event");
  const event = parse(readFileSync(process.env.GITHUB_EVENT_PATH), "event");
  requireMatch(event.repository?.full_name === repository, "event repository mismatch");
  const checksum = digest(findings);
  const path = `receipts/${base}/${checksum}.json`;
  git(["fetch", "--no-tags", "--depth=1", "origin", "+refs/heads/ci-relaxation-receipts:" + ref],
    "receipt branch unavailable");
  const tip = git(["rev-parse", "--verify", ref], "receipt ref unavailable").toString().trim();
  const raw = git(["show", tip + ":" + path], "receipt missing");
  const sig = git(["show", tip + ":" + path + ".sig"], "signature missing");
  const r = parse(raw, "receipt");
  requireMatch(r?.schema_version === "ci-gate-relaxation/v1", "invalid receipt version");
  requireMatch(r.repository === repository && r.base_sha === base, "repository or base mismatch");
  requireMatch(Number.isSafeInteger(r.pull_request) && r.pull_request > 0 && sha.test(r.pr_head_sha), "invalid PR binding");
  requireMatch(r.findings_sha256 === checksum && JSON.stringify(r.findings) === JSON.stringify(findings), "findings mismatch");
  requireMatch(typeof r.reason === "string" && r.reason.trim() && typeof r.review_ref === "string" &&
    r.review_ref.trim() && /^[a-zA-Z0-9_-]{16,128}$/.test(r.nonce) && typeof r.nonce === "string", "invalid reason, review or nonce");
  validity(r.issued_at, r.expires_at);
  requireMatch(r.result_tree === git(["rev-parse", head + "^{tree}"], "tree missing").toString().trim(), "result tree mismatch");

  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    const pr = event.pull_request;
    requireMatch(pr?.base?.sha === base && pr.head?.sha === r.pr_head_sha && event.number === r.pull_request,
      "PR number, base or head mismatch");
    const parents = git(["show", "-s", "--format=%P", head], "merge parents unavailable").toString().trim();
    requireMatch(head === process.env.GITHUB_SHA && parents === base + " " + r.pr_head_sha, "tested merge mismatch");
  } else {
    requireMatch(repository === backend && process.env.GITHUB_EVENT_NAME === "push" && event.ref === "refs/heads/main" &&
      event.before === base && event.after === head && head === process.env.GITHUB_SHA, "push range mismatch");
    const parent = git(["show", "-s", "--format=%P", head], "push parent unavailable").toString().trim();
    const title = git(["show", "-s", "--format=%s", head], "push title unavailable").toString().trimEnd();
    requireMatch(parent === base && title.endsWith(`(#${r.pull_request})`), "squash parent or PR title mismatch");
  }

  const registry = repository === backend ? "release-authority-keys.json" : "ci-relaxation-keys.json";
  const keys = parse(git(["show", base + ":docs/governance/" + registry], "base key registry unavailable"), "key registry");
  requireMatch(keys.schema_version === "release-authority-keys/v1" && Array.isArray(keys.keys), "invalid base key registry");
  const matches = keys.keys.filter(k => k.key_id === r.key_id);
  requireMatch(matches.length === 1 && matches[0].revoked_at === null, "unknown, ambiguous or revoked key");
  const {principal, public_key: publicKey} = matches[0];
  requireMatch(/^[a-zA-Z0-9_-]+$/.test(principal) && typeof principal === "string" &&
    /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256) [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(publicKey), "invalid base signing key");
  const dir = mkdtempSync(join(tmpdir(), "gate-receipt-"));
  try {
    const authorizationPath = join(dir, "receipt.json");
    const signaturePath = authorizationPath + ".sig";
    writeFileSync(authorizationPath, raw);
    writeFileSync(signaturePath, sig);
    requireMatch(verifySshSignature({ namespace, authorizationPath, signaturePath, principal, publicKey }).ok, "invalid SSH signature");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return `authorized ${path} PR #${r.pull_request} expires ${r.expires_at} nonce ${r.nonce}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(authorize(parse(readFileSync(0), "detector input")));
  } catch (error) {
    console.log("receipt denied: " + error.message.split("\n")[0].slice(0, 250));
    process.exitCode = 1;
  }
}
