import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classify } from "./classify-ci.mjs";

test("both candidate ranges classify real pathname changes conservatively", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-classify-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=CI",
        "-c",
        "user.email=ci@example.invalid",
        ...args,
      ],
      { cwd },
    )
      .toString()
      .trim();
  git("init", "-q");
  git("commit", "-qm", "base", "--allow-empty");
  for (const [path, expected] of [
    ["docs/engineering/change.md", [true, false]],
    ["apps/server/src/shared/account.test.ts", [false, false]],
    ["apps/web/src/help.md", [false, true]],
    ["packages/shared/README.md", [false, true]],
    ["unknown/new\npath.md", [false, true]],
    ["scripts/classify-ci.mjs", [false, true]],
  ]) {
    const base = git("rev-parse", "HEAD");
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), "sample");
    git("add", "--", path);
    git("commit", "-qm", "change");
    for (const event of ["pull_request", "push"]) {
      assert.deepEqual(classify(event, base, git("rev-parse", "HEAD"), cwd), expected, path);
    }
  }
  const current = () => git("rev-parse", "HEAD");
  let base = current();
  chmodSync(join(cwd, "docs/engineering/change.md"), 0o755);
  git("add", "docs/engineering/change.md");
  git("commit", "-qm", "mode");
  assert.deepEqual(classify("push", base, current(), cwd), [false, true]);
  base = current();
  symlinkSync("other", join(cwd, "docs/engineering/link.md"));
  git("add", "docs/engineering/link.md");
  git("commit", "-qm", "link");
  assert.deepEqual(classify("pull_request", base, current(), cwd), [false, true]);
  base = current();
  git("mv", "apps/web/src/help.md", "docs/engineering/same.md");
  git("commit", "-qm", "move between scopes");
  assert.deepEqual(classify("push", base, current(), cwd), [false, true]);
  assert.deepEqual(classify("push", current(), current(), cwd), [false, true]);
  assert.throws(() => classify("push", "", current(), cwd));
});
